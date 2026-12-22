# Agent permission levels: ask before risky actions, answer from a card

Status: the levels and the launch flags are in `feat/permission-levels`. This adds answering from a decision card (Slack and the dashboard).

## Problem

Every agent ran with permissions skipped. An owner who wanted a say before an agent pushed, published or deleted had no setting for it. The first step added three levels, but the owner still had to open the agent's terminal to answer. An agent could sit at a dialog for hours with nobody at that screen.

## Levels

| Level | What runs without asking | Launch |
|---|---|---|
| `full` (default) | everything | `--dangerously-skip-permissions` (unchanged) |
| `ask-risky` | routine commands and edits inside the project | `--permission-mode acceptEdits` plus allow / ask rules |
| `ask-all` | nothing: every command and edit asks | `--permission-mode default` |

Crewly's own guards (control plane, credentials, destructive git) apply at every level. They are deny rules and hooks, not prompts.

### Resolution order

Member → team → global default (`settings.general.agentPermissionLevel`) → `full`. Unknown stored values are skipped. The orchestrator is always `full`: a stuck orchestrator stops every team. Only the owner can change a level.

Code: `backend/src/services/agent/permission-level.ts` (pure), `permission-level.resolver.ts` (lookups).

### What asks at `ask-risky`

`ASK_RISKY_ASK_RULES` in `permission-level.ts`, written to the per-session settings file next to the guards' rules:

- Code leaving the machine: `git push`, `gh pr merge`, `gh pr create`, `gh release`, `gh repo delete`.
- Publishing and deploying: `npm` / `pnpm` / `yarn` / `cargo publish`, `twine upload`, `docker push`, `vercel`, `netlify deploy`, `fly deploy`, `firebase deploy`, `gcloud … deploy`, `kubectl apply` / `delete`, `terraform apply` / `destroy`, `doctl`.
- System-wide changes: `sudo`, `brew install` / `uninstall`, global `npm` installs, `pip install --user`, `defaults write`, `launchctl`, `crontab`.
- Wide deletes: `rm -r`, `rm -rf`, `rm -fr`.
- Edits outside the project (from `acceptEdits`, not from a rule).

Everything else in `Bash`, `WebFetch` and `WebSearch` is allowed. Claude Code checks `ask` rules before `allow` rules and checks each part of a compound command, so `echo hi && git push` asks too.

If the session settings file is not on the launch command (the guard is switched off, or the owner passes their own `--settings`), the rules have nowhere to go and the agent runs at `ask-all`. It asks more than was chosen, never less. A launch command without `--dangerously-skip-permissions` is the owner's own and is left alone.

This is a way for the owner to be asked. It is not a sandbox: an agent that sets out to dodge the rules (a script that pushes, an alias) can. The guards are what stop an agent.

## Answering from a card

### Flow

```
Claude Code dialog ──PermissionRequest hook──▶ ask.sh ──POST /api/agent-permissions/ask──▶ PermissionAskService
                                                  ▲                                             │ askPrebuilt (kind tool_permission)
                                                  │ answer (held request)                       ▼
                             hook JSON ◀──────────┘◀──────────── onSettled ◀──── owner taps the card (Slack / dashboard)
```

1. **Hook.** At both asking levels `addPermissionAskHooks` adds `config/hooks/agent-permission/ask.sh` to the session settings file: on `PermissionRequest` (every tool) and on `PreToolUse` with matcher `AskUserQuestion`. The hooks already there stay. `full` gets no hook. If the file cannot be rewritten the agent still launches and asks in its terminal only; the launch log says so.
2. **Ask.** The script posts the tool name and a reduced input (see Privacy) to `POST /api/agent-permissions/ask` with the agent's badge. The route accepts only a verified agent (401 for nobody, 403 for the owner or an unproven session header). The agent session comes from that identity, never from the body. An agent whose level in effect is `full` gets `answer: null` at once, so a stray hook cannot create cards.
3. **Card.** `PermissionAskService.ask` posts a decision card through `DecisionService.askPrebuilt`, kind `tool_permission`, in the agent's thread from its own bot:
   - Title: `<Agent> is waiting for your OK`.
   - Question: `<Agent> wants to <what>: <detail>`, for example `Vera wants to push code: git push origin main`. Wording is in `permission-wording.ts`.
   - Options: **Allow once**, **Always allow this** (only when a grant rule exists), **Don't allow**.
   - Deadline: 24 hours, then the answer is "Don't allow".
4. **Wait.** The request is held (long poll, socket timeout off) until the card settles. Claude Code shows its own dialog in the terminal the whole time.
5. **Answer.** The script prints Claude Code's hook JSON: allow → the dialog goes away and the tool runs. Deny → the tool does not run and the agent reads "The owner said not to do this." plus anything the owner wrote. A reply in words that picks no option is a deny with those words, never a yes.

The same tool call asked twice while its card is open (same agent, same sha256 of tool name and reduced input) waits on that one card.

### When the hook's request ends first

| What happened | How the service knows | Result |
|---|---|---|
| The owner answered in the terminal, or the agent stopped | the HTTP connection closes before an answer and before the wait runs out | the card is withdrawn with a note |
| Nobody answered in 25 minutes (`HOOK_WAIT_MS`) | the service's own timer | the script prints nothing, the dialog stays in the terminal, the card **stays open** ("detached") |

The numbers: service wait 1500 s < the script's `curl --max-time` 1560 s < the hook's `timeout` 1620 s (Claude Code's default is 600 s).

### Terminal fallback (a detached card is answered)

Nothing is waiting on the hook any more, so the answer is typed into the dialog — only when `detectPromptOnScreen` says a permission prompt is on the agent's screen right now:

- Allow → Enter (the dialog's first option is always "Yes").
- Don't allow → Escape, and the agent gets `[PERMISSION] The owner said not to do this: <detail>. Do not work around it; say what you will do instead, or ask.`
- No permission prompt showing → nothing is typed and nothing is sent. Logged at info.

Two rules keep a late answer out of the wrong dialog:

- When the same agent asks about a **different** tool call, its detached cards are withdrawn ("The agent moved on"). The old dialog must be gone for a new one to appear.
- Cards from before a backend restart are withdrawn at startup. The asks behind them lived in memory. If one is answered anyway, no key is pressed.

### The agent's own question (AskUserQuestion)

One single-select question with 2–5 options becomes a card: title `<Agent> has a question`, the agent's question, the agent's option labels (cut to the card's 40 characters; the answer carries the full label). The hook answers with `updatedInput.answers`. A reply in the owner's own words is passed through as the answer.

Nothing is ever picked for the owner. The card has no default; it is withdrawn just before its 24-hour deadline, and a skip, a withdrawal or an expiry leaves the question to the terminal menu. A detached question that is answered later is not typed into the menu: the menu is closed with Escape if it still shows, and the agent gets `[ANSWER] The owner answered "<label>" to your question "<question>".`

Several questions at once, multi-select, or more than five options: no card. The terminal menu handles them.

### Grants ("Always allow this")

`permission-grants.ts`, stored in `~/.crewly/permission-grants.json` as `{ [agentSession]: [{ tool, rule, grantedAt }] }`. A grant belongs to one agent session. A covered call is allowed with no card.

| Tool | Rule | Covers |
|---|---|---|
| `Bash` | the first two words of a **simple** command (`git push`) | a later simple command with the same first two words |
| `Write`, `Edit`, `MultiEdit`, `NotebookEdit` | the directory of the file | a later path inside it, after `..` is resolved (compared as normalised absolute paths with a trailing separator) |
| `Read` | the directory of the file | later reads inside it |
| MCP and any other tool | the exact tool name | that tool |

No rule, and so no "Always allow this" option, for: a compound command (`&&`, `||`, `;`, `|`, `&`, backticks, `$(`, a newline, `<`, `>`); a command that starts with a wrapper or interpreter (`sudo`, `bash`, `env`, `xargs`, `ssh`, `node`, `python`, …) or an assignment (`A=1 …`); a command whose second word is a flag (`rm -rf`); a relative path; a file directly in `/`. A compound command is never covered by a grant either.

The grants file and the hook script are write-protected from agents by the control-plane guard.

### Privacy

A hook's stdin holds file contents, edit text and a transcript path. `ask.sh` sends only:

- the tool name;
- `Bash`: `command`, cut to 2000 characters;
- file tools: the file path;
- `AskUserQuestion`: each question's text, header, option labels and descriptions (300 characters each);
- any other tool: nothing.

Never `content`, `old_string` or `new_string`. The route reduces the input the same way again before the service sees it, rejects more than 16 KB, and never logs input values. The card shows the command (300 characters, one line) or the path. The POST goes to the local backend only.

## Alongside the waiting-on-human signal

`specs/2026-09-26-agent-waiting-on-human.md` still runs: an agent at a dialog is marked `waiting_on_human` and the owner gets that notice as before. The card is the place to answer. Two things to know:

- The owner sees both the notice and the card for one prompt.
- Claude Code's "Dangerous rm operation" prompt is declined by the activity monitor on its own. The hook's request then ends and its card is withdrawn.

## Not supported yet

- **Other runtimes** (Codex, Gemini, OpenCode, Antigravity, Crewly Agent): they stay at `full`, and `effectivePermissionLevel` says so.
- **Claude Code's stream-json transport**: no terminal dialog and no hook wiring there; it stays at `full`.
- **Answering from the Cloud portal.**
- **Several questions at once and multi-select questions**: terminal only.
- Grants cannot be listed or removed from the UI. Deleting the entry in `permission-grants.json` removes one.

## Tests

- `permission-level.test.ts`, `permission-level.resolver.test.ts`, `runtime-agent.service.abstract.test.ts`: flags, rules, the hook groups and their order, no hook at `full`.
- `permission-wording.test.ts`, `permission-input.test.ts`, `permission-grants.test.ts`: wording, reduction, fingerprint, rule derivation and coverage (compound-command and path-traversal negatives).
- `permission-ask.service.test.ts`: allow, deny, always-allow, dedupe, detach, terminal fallback, abandon, questions.
- `agent-permissions.controller.test.ts`: who may call, validation, reduction, the `full` short-circuit, a hook that goes away.
- `config/hooks/agent-permission/ask.test.ts`: the real script against a local HTTP server, with jq and with node only.
