# Pre-start check for auto-run commands in project config

Status: implemented. Code: `backend/src/services/autorun/`.

## Problem

Agent runtimes read config from the project they are opened in, and some of it
runs commands with no further question (session hooks, MCP servers, status
lines, credential helpers). Crewly also accepted the runtimes' trust prompts on
the owner's behalf. Opening a project that carried a planted command therefore
ran it.

## Behaviour

1. Right before an agent starts or restarts, the project's config is examined.
2. Nothing found, or everything found was already allowed and is unchanged:
   the start proceeds as before. Entries on the built-in list (below) need no
   approval.
3. Something new or changed, or a file that cannot be checked: the start is
   held and the owner gets a decision card with each command and its file.

A held start is a startup block (`autorun_approval_required`): it is shown on
the agent, automatic restarts skip it, and nothing loops. Trust acceptance
(Claude trust prompts, Gemini folder trust, the Codex hook-trust flag) happens
only on the far side of this check.

## Where the check runs

`RuntimeAgentService.executeRuntimeInitScript` calls it first, which covers
every PTY runtime and every caller (first start, restart, resume, relogin,
suspend/resume, health and context recovery, runtime fallback). The Gemini and
Antigravity overrides call it themselves, and the Antigravity stream start in
`agent-registration.service.ts` calls it before opening the stream. Adding a
project pre-trusts it for Gemini only when the check is already clear. The
Antigravity stream respawns after an interrupted turn and checks again first.

Folders given to a session besides its own project (all project folders for the
orchestrator, `addWorkspaceDir`, Gemini `/directory add`) are left out while they
hold unapproved commands. This is precautionary: whether each runtime loads
hooks from an added folder was not measured.

The gate is wired (`startDecisionCards`) before the HTTP server, orchestrator
auto-start and session restore. A start held while no card can be posted is
remembered, and posting is retried.

The `crewly-agent` runtime is not gated. It loads no hooks, `.mcp.json`,
settings or `.env` from the project; its MCP servers come only from the
configuration Crewly passes it.

## What is examined

In the project directory and every directory above it, up to the home directory,
both as the path was given and after resolving symlinks (the user's own config
in the home directory is not examined):

| File | What counts |
|---|---|
| `.claude/settings.json`, `settings.local.json` | hooks, `statusLine`, `subagentStatusLine`, `fileSuggestion`, `apiKeyHelper` and other helper keys, every `env` entry not on a short list of harmless names, enabled plugins, extra marketplaces |
| `.claude/agents/**/*.md`, `.claude/commands/**/*.md`, `.claude/skills/*/SKILL.md` | hooks and MCP servers in frontmatter |
| `.mcp.json` | server commands, with their `cwd` and `env` |
| `.npmrc` | any setting not on a short harmless list (registry, script shell and so on) |
| `.gemini/settings.json`, `.gemini/extensions/*` | hooks, MCP servers, tool discovery and call commands |
| `.codex/hooks.json` | hooks |
| `.codex/config.toml`, `.codex/agents/*.toml` | approved as a whole file when it mentions anything that can run, pull in other config or plugins, or move model traffic |
| `.agents/`, `_agents/`, `.agent/`, `_agent/` (Antigravity) | every `command` in hooks, MCP, sidecar and plugin files; the plugin list |
| `opencode.json(c)`, `.opencode/` | every `command`, plugin names, plugin and tool scripts |

`.cursor/rules`, `.cursorrules` and `.vscode/tasks.json` are only named on the
card: Crewly does not start those editors. They never hold a start.

The MCP server entry Crewly writes into project files is ignored only on an
exact match of name, program, package and flags.

The count and names of the examined files are logged at every check, including
zero.

## Built-in list of well-known public tools

Fixed in `AUTORUN_CONSTANTS.KNOWN_TOOLS`. No model decides what is on it, and
being in the project already is never a reason to pass. The list trusts the
publishers: the npx tools run at `@latest`.

| Entry | Exact match |
|---|---|
| Playwright MCP | MCP server `command: npx`, `args`: `[-y] @playwright/mcp@latest [--headless]` |
| Chrome DevTools MCP | MCP server `command: npx`, `args`: `[-y] chrome-devtools-mcp@latest` |
| Official Claude plugins | `enabledPlugins["<name>@claude-plugins-official"]: true` |

An MCP entry matches on the parsed object: keys exactly `command` and `args`
(no `env`, `cwd`, `headersHelper` or anything else).

A matching entry still asks when the project changes what would run:

- npx tools: any flagged `.npmrc` setting or any flagged `env` entry in a
  settings file; for entries in Gemini config, an env file (see below); an `npx` or
  `node` program file in the project folder (Windows looks there first); a
  local copy that npx may prefer, in the project or any folder above it up to
  the filesystem root (`node_modules/<package>`, a `node_modules/.bin` file
  named like the spec, the install record `node_modules/.package-lock.json`, or
  a `package.json` with that package or bin name).
- Plugins: `extraKnownMarketplaces` redefines `claude-plugins-official`, or a
  settings file has any flagged `env` entry.

The local-copy rule is wider than what npx 11 was measured to use (a bin file
named `<package>@latest`, or an installed copy with a matching install record).

The list never overrides a refusal: an item the owner declined, or a command
with the same text as a declined one, is still held. An unreadable file in the
same scan holds the start as before. Start, `/clear` and the mid-session
re-check use the same rule. Each check logs how many items were examined,
passed by the list (and which) and still need approval; the mid-session
re-check appends it to `<CREWLY_HOME>/logs/autorun-check.log`.

An open card that asks about an item the list now passes is withdrawn when the
server starts; anything else it asked about goes on a new, smaller card, and
agents with nothing left to approve are restarted.

Env files. Gemini CLI loads `.env` and `.gemini/.env` from the project or a
folder above it, so for entries in `.gemini/` config each of those files (the
user's home directory excepted) is read with dotenv's own parser. Any name
outside `HARMLESS_ENV_NAMES` and `KNOWN_TOOLS.HARMLESS_DOTENV_NAMES` takes the
pass away, as does a file that cannot be read or yields no names from non-comment
text. There is no list of dangerous names. `.mcp.json` entries are not held for
env files: a probe MCP server started by Claude Code 2.1.351 (print mode,
`--mcp-config`) received the shell's variables and none from the project `.env`.
Not verified with Gemini CLI itself.

## Changes while an agent runs

Measured with harmless markers on the installed versions:

| Runtime | A hook added or changed mid-session | What Crewly does |
|---|---|---|
| Claude Code 2.1.349 | hot reloads (also fires `SessionStart` on `/clear` and compaction) | a `ConfigChange` hook in Crewly's injected settings re-scans and refuses the change (exit 2) while anything is not allowed; skill and agent frontmatter hooks are covered; Crewly's own `/clear` is not sent then |
| Antigravity 1.5.32 | runs on the next prompt | no hook can refuse it, so Crewly holds its own message delivery (queued, card posted, tried again every minute) |
| Codex 0.177.1 | not run until `/new`, which Crewly never sends | nothing |

Gemini CLI and OpenCode were not installed, so their reload behaviour is untested.

**Held work is kept.**
- A held Antigravity message is queued on disk. It goes out once, in order,
  after approval, also after a backend restart. If the owner wrote it, the
  owner-message watchdog posts one note that the agent is waiting for approval
  and does not nudge the agent until then.
- When a new task needs Claude's conversation cleared and `/clear` is skipped,
  the task is held (same card as at launch), retried every minute, and delivered
  after the clear. A context-size clear is skipped and tried again later;
  the runtime's own auto-compaction covers a full context meanwhile.
- If the owner declines, the conversation is kept and the task is delivered
  into it.

## Approval

- Stored in `<CREWLY_HOME>/runtime/autorun-approvals/approvals.json`, outside
  the project, in a directory the agent guard rules protect. Only the owner
  decision API settles the card.
- Keyed by content: config file path relative to its directory, the command,
  its `cwd` and `env`, and the content hash of each local script or program the
  command names, resolved against that `cwd` (any size). The same content
  in a worktree or a second agent reuses the answer and shares one card.
- When the program behind a command was not checked (a package runner, a
  program on PATH, a URL, a directory, `npm run x`, `make`, `cd x && ./run.sh`),
  only the text is approved and the card says so.
- Names, paths and commands from the project are flattened to one line and
  secrets are masked before they go on the card.
- A refusal of an unreadable file is remembered by its content or error.
- Card answers: **Allow these commands** (held agents restart), **Keep held**
  (default; an explicit answer is remembered, an expired card is not), or
  **Check again** when there are only unreadable files.

## Upgrade behaviour

There is no grandfathering: a planted command already on disk must not be
accepted because it was there first. After the upgrade, the first start of each
agent whose project has auto-run commands that are not on the built-in list is
held, with one card per distinct
content. Agents on projects without any start as before. Owners should expect
the cards right after restarting the server; allowing them restarts the held
agents.

## Limits

- The built-in list cannot see how the machine itself resolves `npx` (global
  installs, the user's own npm config and environment). A variable another tool
  loads from a file other than `.env` or `.gemini/.env` is not seen. That Claude
  Code ignores `.env` was checked only in print mode with `--mcp-config`.
- A card that mixed a listed command with something else and was declined
  keeps the listed command held too.
- Only files the command executes (the program, or the script handed to an
  interpreter) are hashed, not what those scripts load (including packages in a
  committed `node_modules`, which `npx x@latest` may prefer). Data arguments and
  redirect targets are left out, so a hook that writes a log does not ask again
  after every run.
  A command whose program cannot be resolved to a local file is approved by its
  text.
- Instructions written in `CLAUDE.md`, rules or prompts are not commands and
  are not checked.
- A person typing a prompt, `/clear` or `/new` in the terminal is not checked.
  Claude Code starts a `.mcp.json` server added mid-session on such a `/clear`
  (no hook fires for it); Antigravity runs a changed hook.
- The `ConfigChange` hook is only there when Crewly injects its settings (not
  with the control-plane guard switched off, a custom `--settings`, or without
  `--dangerously-skip-permissions`).
- An allowed hook whose script file changes runs the new script until the next
  start.
- Antigravity: a hook changed in the middle of a turn runs without a check.
  The hold also does not cover forced writes and key presses.
- The approval file is protected by guard rules and the decision API, not by
  operating system permissions.
- A folder added to a running session by a person typing the command is not
  examined.
- Nested agent and command files are examined whether or not a runtime loads
  them; that was not verified live.
- To allow something once refused, change it, or remove it from the approval
  file's `declined` list.
