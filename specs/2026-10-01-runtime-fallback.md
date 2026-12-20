# Runtime fallback when a runtime runs out of usage

Status: implemented (feat/runtime-fallback)
Date: 2026-10-01

## Problem

Every agent runs on one runtime (Claude Code, Codex, Antigravity, the
in-process Crewly Agent on DeepSeek, …). When that runtime's account runs out
of usage (Claude's 5-hour / weekly limit, Codex's usage limit, a Gemini daily
quota, an empty DeepSeek balance) every agent on it stops answering until the
limit resets — hours, sometimes days. The owner is usually away from the
machine and only notices when nothing gets done.

## What happens now

1. **Detect.** The agent's live terminal output (and, for the in-process
   Crewly Agent, the error of a failed run) is matched against
   `usage-limit-rules.ts`. A match is one of:
   - `usage_limit` — the account is out of usage. The reset time is parsed
     when the message carries one ("resets 3pm (America/Los_Angeles)",
     "try again at 4:05 PM", "try again in 2 days 3 hours", `|1767225600`).
   - `transient` — a plain 429 / overloaded / "Too Many Requests". The
     runtime retries those itself, so nothing happens — unless the same
     session keeps hitting them (4 within 10 minutes), which is then treated
     as a usage limit with a 30-minute horizon.

   Login expiry (`login-expiry-rules.ts`) is checked first and always wins:
   it goes to the existing re-login flow, never to a fallback.
   Usage-limit rules require the context a real limit message carries
   (a reset time, the `·` separator, `/upgrade`, an API 429 error), so an
   agent reading this very code does not trip them.

2. **Confirm.** For Claude Code the live probe (`claude -p … --model haiku`,
   the harness-login-probe approach) is run once: if the account answers
   normally the match was a false positive and is ignored for 10 minutes.
   Other runtimes are trusted (their errors come from the API, not text an
   agent could echo).

3. **Mark the runtime exhausted** (account-wide, per machine), with the
   parsed reset time when known.

4. **Switch the agent** that hit the limit, at its next safe point (the
   moment it is not mid-turn — a limit ends the turn anyway; at most 3
   minutes of waiting):
   - pick the first runtime in its fallback chain that is installed, has a
     working login and is not exhausted itself;
   - save its conversation: a handover file under `<CREWLY_HOME>/handover/`
     (the same mechanism a too-big conversation uses at restart) with the end
     of the old conversation and the WorkItem it was on;
   - remember the old conversation id (for the switch back) and clear it so
     the new runtime starts fresh;
   - record `runtimeOverride: { runtime, primary, reason: 'usage_limit',
     since, until? }` — the member's configured runtime is NOT changed;
   - stop the session and relaunch the same member (same session name,
     role, team, project) — `createAgentSession` resolves the override;
   - the kickoff tells the agent to read the handover and continue its
     WorkItem; the owner messages it had not answered are re-delivered
     (owner-message watchdog), and queued messages are flushed.

5. **Account-wide.** Other agents on the exhausted runtime are not woken.
   They switch when they next get work: a message for such an agent is
   queued, the switch runs, and the queue is flushed by the new session's
   registration. A stopped agent that is started while its runtime is
   exhausted starts directly on the fallback.

6. **The orchestrator** follows the same rule (setting `orcFollows`,
   default on).

7. **Switch back — only after a probe of the primary passes.** While a
   runtime is exhausted, a periodic check runs: at the parsed reset time
   (+2 min), and otherwise every `probeIntervalMinutes` (default 15).
   Probes: Claude Code — one `claude -p … --model haiku` turn; Crewly Agent
   — one `max_tokens: 1` request to each provider its agents use (DeepSeek:
   HTTP 402 = still out). A probe that fails or cannot tell (`unknown`)
   keeps the fallback. Runtimes without a probe (`unsupported`: Codex,
   Antigravity) come back only on their parsed reset time.
   - **Out of credit (`billing`)** — DeepSeek 402 `Insufficient Balance`,
     "credit balance is too low", `insufficient_quota` — is its own kind:
     no reset time, never retried on a timer, probed at most every 6 h.
   - **Backoff:** a limit seen again within 3 h of a switch-back counts
     as a failed switch-back, so the count only starts over after one that
     sticks. After failed switch-backs the next one waits 30 min, 1 h, 2 h,
     4 h, then 8 h at most (billing keeps its own 6 h probe, up to 24 h), never
     before a known reset time, and the owner is not notified again.
   - **One agent first:** a runtime that comes back on a clock (no probe
     could prove it) is tried by one idle agent, not the orchestrator when
     another will do. The others, running or stopped, stay on their fallback
     until it has run there for 10 min without a limit; if it hits one, that
     is a failed switch-back and nobody else moves. (Fixes 2026-12-18:
     Antigravity's rate limit came back 48 min after each switch-back, the
     30-min window reset the count, and every Antigravity agent flapped
     with it: 110 switches, the orchestrator relaunched 29 times in 2 days.)
   (Fixes the 2026-10-01 flap: the orc on DeepSeek with no balance was
   switched back after 15 min on an "unknown" probe, failed again with 402
   8 s later, and switched away again.) When
   the runtime is back, every overridden agent reverts **at its next idle
   boundary** (never mid-turn, never while a message is being delivered or
   queued): the override is cleared, the old conversation id is restored so
   the primary resumes its own conversation, and a note tells it what
   happened. Stopped agents just lose the override.

8. **Notify the owner once per event**, in English, through the machine's
   orc-bot DM (the re-login notifier):
   - "Claude Code hit its usage limit on iriss-air (resets ~3:00 PM PDT).
     12 agents switched to DeepSeek until then." — sent 45 s after the first
     switch so the count is meaningful; agents that will switch later are
     mentioned ("others switch when they next get work").
   - When no fallback is available: "… No fallback runtime is available, so
     its agents wait until it resets. Set one in Settings → Runtimes."
   - Out of credit (`billing`): "DeepSeek is out of credit — top up at
     platform.deepseek.com. Orc is running on Claude Code meanwhile." —
     once; nothing more until it is topped up.
   - Once on switch-back: "Claude Code is available again on iriss-air.
     5 agents are switching back from DeepSeek as they finish their turn."
   Notice flags are persisted, so a restart never re-sends one.

## Settings (Settings → Runtimes → Fallback)

Stored in `<CREWLY_HOME>/runtime-fallback.json` (`settings` section).

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch |
| `chain` | `['claude-code', 'crewly-agent', 'antigravity-cli']` | Global fallback order (entries may be `claude-code@<account>`, see below) |
| `memberChains` | `{}` | Per-member override, keyed by member id |
| `orcFollows` | `true` | The orchestrator switches too |
| `crewlyAgentModel` | `deepseek/deepseek-chat` | Model a Crewly Agent fallback runs |
| `probeIntervalMinutes` | `15` | Switch-back probe cadence |

The chain lists every runtime in order; an agent uses the entries that are
not its current runtime. Only runtimes that are installed and have a working
login are selectable in the UI; the others are shown disabled with the
reason ("Not installed", "Not signed in", "No DeepSeek API key", "Retired").
Availability is checked again at switch time.

## API

- `GET /api/system/runtime-fallback` — settings, every runtime with
  `selectable` / `reason`, exhausted runtimes (since, until, rule), and the
  active overrides (session, member name, runtime, primary, since, until,
  revertPending).
- `PUT /api/system/runtime-fallback/settings` — partial update; unknown
  runtime ids are rejected (400).
- `POST /api/system/runtime-smoke-test { runtime }` — starts a smoke test
  and returns `{ jobId }` (`?wait=1` waits for the result, ≤ 5 min).
- `GET /api/system/runtime-smoke-test/:jobId` — job state and result.
- Team member objects in `GET /api/teams` carry `runtimeOverride` while one
  is active; the UI shows a badge "on DeepSeek (Claude limit)".

## A second Claude Code account (issue #942)

The owner may have more than one Claude Code account of their **own** (add only
Claude Code accounts that the owner owns, never someone else's). Each
extra account is a fallback target of its own: `claude-code@<name>`.

- **One config dir and one login per account** — no switching inside one
  login (in-place account switching is unreliable upstream,
  anthropics/claude-code#94195). The config dir is
  `<CREWLY_HOME>/claude-accounts/<name>/`; the login is Claude Code's own
  (`claude auth login` with `CLAUDE_CONFIG_DIR` set to that dir); Claude Code
  keeps the credential itself and Crewly stores no token. Accounts signed in
  by an older Crewly keep a legacy `claudeAccounts.<name>` token in
  `harness-credentials.json` (mode 0600) until they are signed in again
  (see the 2026-10-17 no-token sign-in section of onboarding-harness-login.md). A credentials file left in the dir by
  a manual `CLAUDE_CONFIG_DIR=… claude /login` counts too. A new dir starts
  with the default login's `settings.json` and its first-run answers
  (`hasCompletedOnboarding`, `bypassPermissionsModeAccepted`, `theme`), never
  its credentials. Names: 1–32 of `a-z0-9_-`, not `code`, `cli`, `account`,
  `accounts`, `default`, `claude`. Code: `services/harness/claude-accounts.ts`.
- **Chain.** `claude-code@<name>` is a valid chain entry (global or
  per-member), e.g. `claude-code → claude-code@work → crewly-agent →
  antigravity-cli`. It is selectable when Claude Code is installed and the
  account has a login ("Not signed in (reply `login claude work` in Slack)"
  otherwise). Plain `claude-code` is the machine's default login; a member's
  configured runtime is never an account.
- **Running on an account.** The override records the target
  (`runtime: 'claude-code@work'`). Everything that decides *how* to talk to a
  session still sees `claude-code` (`effectiveRuntimeType`); the account comes
  from `effectiveClaudeAccount(sessionName)`. Every spawn path
  (`buildAgentIdentityEnv`) then adds `CLAUDE_CONFIG_DIR=<dir>`,
  `CLAUDE_CODE_OAUTH_TOKEN=<its token>` and blanks `ANTHROPIC_API_KEY`, so
  the default login's credentials cannot win. Its conversations live in its
  own dir (resume checks, handovers, the fresh-conversation / context-cap
  paths and token usage read them there; usage and the fresh-conversation
  paths also check `~/.claude`, since a session that switched accounts has
  transcripts in both). Transcript lookups try the realpath cwd slug before
  the raw one, so an agent under a symlinked cwd (`/tmp` on macOS) resumes.
  The badge reads "on Claude Code (work) (Claude limit)".
- **Per account.** A usage limit seen in a session on an account marks that
  account exhausted (`exhausted['claude-code@work']`), not the default login;
  its confirm / switch-back probe runs `claude -p` with the account's env;
  notices name it ("Claude Code (work) hit its usage limit …"). When the
  default login is back, agents on an account revert to it at their idle
  boundary like any other fallback.
- **Login expiry on an account** (expiry text or a sign-in screen in a session
  on an account) goes to the runtime fallback, not the re-login flow: the
  account is marked `kind: 'login'`, the agent moves on along its chain, and
  the owner gets one DM: "Claude Code (work) is signed out on iriss-air. Reply
  `login claude work` to sign it in again. 1 agent switched to DeepSeek
  meanwhile." After the sign-in the account is probed and comes back.
- **Signing an account in** goes through the existing phone re-login flow:
  `login claude@work` / `login claude account work` / 「登录 claude 账号 work」
  in the owner DM (the bare `login claude work` only for an account that
  already exists, so "login claude please" is never an account), the orchestrator's `harness-login --account work`, or Settings →
  Runtimes → Advanced → "More Claude Code accounts" (the link goes to the
  owner's Slack DM). The broker runs `claude auth login` with the account's
  `CLAUDE_CONFIG_DIR` and none of the default credentials; the code the owner
  pastes back is typed in; Claude Code stores the login in that account's dir. No
  agent is restarted; the fallback is told (`onAccountLogin`).
- **API.** The snapshot carries `claudeAccounts: [{ name, target, signedIn }]`;
  `POST /api/system/runtime-fallback/claude-accounts { name }` adds one and
  starts its sign-in (`…/:name/login` sends a fresh link);
  `DELETE …/claude-accounts/:name` removes its token, its dir and its chain
  entries.
- **Not covered.** An agent moved past an account (both the default login and
  the account out) is not moved "up" to the account when only the account
  comes back; it reverts when the default login is back. Smoke tests run on
  the default login (test Claude Code itself).

### Failback to the better account, and stale marks (2026-10-16)

Incident: the orc (configured on DeepSeek, out of credit since Oct 1) sat on
`claude-code@<name>` showing Claude's weekly-limit menu while the default
login had usage again. Both Claude targets were marked out of usage until the
weekly reset; the owner had signed the default login in again and other
agents ran fine on it, but nothing cleared the mark, and a revert only ever
went back to the configured runtime.

- **Prefer the better target.** While an agent's configured runtime is still
  out, it moves at its next idle boundary to the earliest available entry of
  its chain when that ranks before the one it is on (handover direction
  `upgrade`). It never moves *down* at an idle boundary; that still happens
  when it next gets work. A start (`resolveLaunch`) of an agent with an
  override picks the best target too, including moving off a target that ran
  out meanwhile.
- **Stale marks are cleared** when (a) the reset time passes and the probe
  answers (unchanged), (b) the owner signs that login in again — the default
  login (`onRuntimeLogin`, from the re-login flow's success) or an account
  (`onAccountLogin`, now for usage marks too, not only sign-outs) — and the
  probe answers, or (c) any session on that target is seen working: a Claude
  Code `PreToolUse` hook (the model produced a tool call, impossible while
  out of usage) more than 2 minutes after the mark (`reportWorking`,
  throttled to once a minute per session).
- **`login` in an agent's own bot DM** (the orc's too) while it sits at a
  sign-in screen signs in the account it actually runs on, not always the
  default login.

## Antigravity CLI on a Gemini API key (`antigravity-cli@api`)

The counterpart of a Claude Code account on an Anthropic API key (#1784) for
Antigravity CLI: when its Google subscription login runs out of quota, its
agents move to a Gemini API key (billed per use) until the quota resets.

- **Key.** Settings → Runtimes → Advanced → "Antigravity CLI: Gemini API key
  fallback" (`PUT/DELETE /api/system/runtime-fallback/antigravity-api-key`).
  The key is checked against the Gemini API and stored in the harness
  credentials file as `antigravityFallbackApiKey`, apart from the Antigravity
  key in Settings → Runtimes (that one switches agy as a whole to API mode).
  Saving it puts `antigravity-cli@api` right after `antigravity-cli` in the
  global order; removing it (refused while an agent runs on it) takes it out
  of every order. The snapshot carries `antigravityApiKey: boolean`, never the key.
- **Session only.** A session on `antigravity-cli@api` runs `agy` with
  `--settings {"modelProvider":"gemini"}` (agy 1.6+: settings for this
  session only, never saved) and the key as `GEMINI_API_KEY` in its spawn
  env. agy's own `settings.json` keeps its auth mode, so every other agy agent
  stays on the Google login. Verified 2026-12-17 against agy 1.6.0: without
  the key agy refuses with "GEMINI_API_KEY … is not set"; with a fake key the
  Gemini API answers `API_KEY_INVALID`; the global settings were untouched.
- **Available** when agy is installed, the key is saved and agy's Terms are
  accepted. A limit seen on such a session marks `antigravity-cli@api` (not
  the subscription) and the agent moves on along its chain.
- **Detection.** agy's subscription quota message — `Individual quota
  reached. Please upgrade your subscription to increase your limits. Resets
  in 18h18m5s.` — is a `usage_limit` (it was read as a transient rate limit,
  so no fallback ran: Lyra and six others on 2026-12-17). Compact durations
  (`18h18m5s`) are parsed for the reset time, which is what brings the agents
  back (Antigravity has no probe).

## More accounts: Antigravity CLI, Codex CLI, Crewly Agent profiles

Settings → Runtimes → Advanced → **More accounts** adds, like Claude Code's
accounts, the owner's other accounts of other runtimes as fallback targets
`<runtime>@<name>` (services/harness/runtime-accounts.ts). Names follow the
Claude account rules; `api` is reserved (`antigravity-cli@api` is the
fallback Gemini key). Add only accounts that the owner owns.

| Target | What it is | Sign-in | Selected by |
|---|---|---|---|
| `antigravity-cli@<name>` | another Google login of agy | `agy login --no-browser` relayed to the owner's Slack DM | its own HOME |
| `codex-cli@<name>` | another ChatGPT login, or an OpenAI API key | `codex login --device-auth` relayed to Slack, or `codex login --with-api-key` (key on stdin) | its own `CODEX_HOME` |
| `crewly-agent@<name>` | a profile: provider/model + its own API key | none (key checked with the provider when saved) | its key in the child env, its model at launch |

### Antigravity: an account is a HOME

agy has no flag or variable that moves its login: only HOME does (checked
2026-12-17 with agy 1.6.0: `ANTIGRAVITY_*_DIR`, `XDG_*` change nothing). An
account runs with `<CREWLY_HOME>/antigravity-accounts/<name>/home`:

- every entry of the owner's home is a link (git, ssh, `.crewly`, projects
  keep working in the agent's shells); entries the owner creates later are
  linked at the next launch;
- `.gemini` is a real folder linking the owner's entries but
  `antigravity-cli`, which links the owner's settings, conversations, brain
  and skills but keeps to itself the login file
  (`antigravity-oauth-token`) and the server/session state (`daemon`,
  `presence`, logs, `jetski_state.pbtxt`, `installation_id`, …);
- macOS: agy also reads its login from the login keychain (service
  `gemini`), and a keychain login wins over the account's own file (checked:
  with the keychain in sight a bogus account file still reports the owner's
  login). So `Library` is a real folder linking everything but `Keychains`.
  **Caveat:** every keychain login is out of sight in that HOME, e.g. `gh`
  (stored in the keyring) reports its token invalid. An agy-account agent
  cannot use `gh` / git's osxkeychain helper unless a token reaches it
  another way.
- account sessions run agy with `--no-server` (its embedded server), so a
  shared `agy server` of another login never serves them; the account's own
  `daemon` folder keeps its servers apart anyway.

Signed in = the account's login file exists, or `agy login --status` with
that HOME said so (re-checked at most every 5 minutes at availability time,
and forgotten after a sign-in). Crewly never reads the file. The default
login's settings and stored key are left alone by an account sign-in.

### Codex: an account is a CODEX_HOME

`<CREWLY_HOME>/codex-accounts/<name>` links the owner's `~/.codex` entries
but `auth.json`, the locks, the app-server daemon state, logs and `tmp`;
`sessions` / `archived_sessions` are linked (created in `~/.codex` when
missing) so every account resumes the same conversations; `config.toml` is
copied once. An API-key account is `codex login --with-api-key` on that
folder: Codex keeps the key there, Crewly stores only a marker
(`codexApiKeyAccounts`) to show "API key (billed per use)". A session on an
account gets `CODEX_HOME` and a blank `OPENAI_API_KEY`, so a Settings key
cannot win over the account's login.

### Crewly Agent profiles

`crewlyAgentProfiles.<name> = { model, apiKey }` in harness-credentials.json
(0600). A session moved to `crewly-agent@<name>` launches with the profile's
model (also when the member's own runtime is the Crewly Agent) and its
child env carries the key under every env name of the provider; other
sessions keep the Settings keys. The switch-back probe sends one tiny
request with the profile's own key. Billing top-up links follow the
profile's provider.

### Everything else is shared with Claude accounts

Availability (installed + signed in + Terms of the runtime), out-of-usage
marks per target, the chain walk, login expiry of an account session (the
account is marked signed out and the agent moves on; the notice says to sign
it in again in Settings), and "a signed-in account joins the order right
after its runtime's last entry" (last when the runtime is not in the order).
A Codex API-key account and a profile join the order when saved.

API: `POST /api/system/runtime-fallback/runtime-accounts { runtime, name,
apiKey?, model? }`, `POST …/runtime-accounts/:runtime/:name/login`,
`DELETE …/runtime-accounts/:runtime/:name` (409 while an agent runs on it).
The snapshot lists them as `runtimeAccounts` (never a key).

## Runtime smoke test

For one runtime, through the backend's own REST API (the same calls the
owner's dashboard makes):

1. `create_team` — temp team `zz-runtime-smoke-<runtime>` with one member
   (`smoke`, role `developer`, that runtime). A leftover team of that name
   is deleted first.
2. `start_member` — start it.
3. `agent_ready` — wait until the member is registered (`active`). While
   waiting, the screen is read: if Antigravity shows its first-run Terms
   screen the test fails with "Antigravity needs its terms accepted once"
   and the captured screen text. Crewly never accepts terms for the owner.
4. `send_task` — deliver: run `echo ok > <tmp file>` with bash, then reply
   with a fixed token (`SMOKE-<nonce>`) through the reply/report skill.
5. `bash` — the file exists and contains `ok`.
6. `reply` — the token shows up in the agent's output / reply.
7. `cleanup` — stop and delete the team and its scratch project, and kill
   the session if a refused start left its PTY behind (always, also on
   failure).

A smoke-test team gets no Slack team channel, owner invite or agent app.
When a refused start already removed the session, the screen comes from
the session's log (`/api/sessions/:name/logs`); secrets are redacted.

The whole test is bounded by 5 minutes. The result names the failing step
and carries the last screen text. Smoke-test sessions never get a fallback
override (they must test the runtime itself).

## Antigravity login state

`/api/harness` reports Antigravity `logged_in` via `env:GEMINI_API_KEY` only
when the variable holds a real value: empty, whitespace-only, quote-only
(`""`, `''`) and placeholder values (`undefined`, `null`, `changeme`,
`your-…-key`) count as not set. Note: the backend loads `.env` from its
working directory (dotenv), so a key there counts even when the owner's
shell has none.

## Related fixes found by the live test (2026-10-01)

- The Crewly Agent reports a failed model call to the backend only as
  "No output generated. Check the stream for errors."; DeepSeek's real
  error (HTTP 402 `Insufficient Balance`) is on the child's stderr. The
  detector reads the error plus the recent stderr.
- The heartbeat monitor marked every in-process (Crewly Agent) member
  "ghost / inactive" seconds after start (no PTY session); it now skips a
  member whose in-process runtime is running. `GET /api/teams/:id` likewise
  counts an in-process runtime as a live session.

## A planned relaunch is not a crash

Every relaunch the fallback does (switch and switch back) marks the session
as a **planned relaunch** (`services/agent/planned-relaunch.registry.ts`, 5
min window, renewed once the new runtime started). While marked:

- `OrchestratorRestartService.attemptRestart({ planned: true })` relaunches
  without the "🟠 Orchestrator Restarted … detected as unresponsive" Slack
  alarm, takes no cooldown slot, counts no attempt, and a failure does not
  count toward giving up; unplanned callers (heartbeat / exit monitors) are
  refused while the window lasts.
- The orchestrator heartbeat monitor skips its checks; the agent heartbeat
  monitor neither downgrades the member as a ghost nor counts dead checks;
  `ClaimService.getHungAgents` (and so `/health` and the hung-orchestrator
  auto-restart) leaves the session out; the old session's grace-revokes are
  cleared.

The fallback's own single DM is the only owner message. A real crash or hang
outside the window is handled exactly as before.

## Non-goals

- No change to a member's configured runtime.
- No automatic acceptance of any runtime's terms.
- No fallback for login expiry (that is the re-login flow).
