---
name: Send Message
description: "Send a direct message to another agent's terminal session."
version: 1.0.0
category: communication
skillType: claude-skill
# Per orchestrator-namespace convention: orc has its own send-message wrapper at
# config/skills/orchestrator/send-message/ which routes through the orc-specific
# message-routing layer (delivery framing, jargon-hygiene gate, owner-vs-agent
# audience distinction). Listing orchestrator here would let orc fall back to the
# generic agent-side path and miss orc-specific behaviors. Keep orchestrator EXCLUDED.
# Spec provenance: 4-piece skill-mistake fix dispatch (Sam→Quinn, post-PR #446 merge).
assignableRoles:
  - developer
  - qa
  - tpm
  - designer
  - frontend-developer
  - backend-developer
  - fullstack-dev
  - qa-engineer
  - product-manager
  - architect
  - generalist
  - sales
  - support
triggers:
  - send message
  - message agent
  - tell agent
  - dm agent
tags:
  - communication
  - agent
  - message
  - terminal
execution:
  type: script
  script:
    file: execute.sh
    interpreter: bash
    timeoutMs: 30000
---

# Send Message

Send a direct message to another agent's terminal session. The message is written to the target agent's PTY using the two-step message mode for reliable delivery.

## Parameters

| Flag | JSON Field | Required | Description |
|------|-----------|----------|-------------|
| `--to` / `-t` | `to` | Yes | Target agent's PTY session name |
| `--message` / `-m` | `message` | Yes | Message text (or pipe via stdin) |
| `--message-file` | — | No | Read message from a file path |
| `--urgent` | — | No | A hold or plan change for an agent that is **busy**: it is handed to the agent at its next tool call instead of after its turn. Honoured only when you are the agent's team lead, the agent that delegated one of its open WorkItems, or the orchestrator; from anyone else the flag is ignored and the message queues as usual. Shown once; the idle delivery then says it was already shown. Use it for "stop" or "change course", not for ordinary updates. |
| `--fyi` | `fyi` | No | A note that needs no answer (status, "done", "deployed"). It does **not** start a turn for the recipient: it is held and delivered together with the recipient's next turn, or on its own after 2 hours if nothing else comes. Several held notes go out as one. |

## Examples — CLI Flags (preferred)

```bash
# Simple message
bash execute.sh --to qa-1 --message "PR #42 is ready for review"

# Multi-line message via stdin (avoids shell escaping)
echo "PR #42 is ready for review. It's passing all tests." | bash execute.sh --to qa-1

# Message from file
bash execute.sh --to qa-1 --message-file /tmp/task-details.txt

# Status that needs no answer: rides along with qa-1's next turn
bash execute.sh --to qa-1 --fyi --message "Deployed 1.2.3 to staging; nothing for you to do"

# Hold a busy worker you delegated to
bash execute.sh --to qa-1 --urgent --message "Hold: do not render, the brief changed"
```

## Examples — Legacy JSON (backward compatible)

```bash
bash execute.sh '{"to":"qa-1","message":"PR #42 is ready for review."}'
```

## Output

JSON confirmation of message delivery.

The skill never waits for a busy recipient. If the recipient cannot take the
message now (a Claude Code agent in the middle of a turn, an agent still
starting, a session that is down), the output has `"queued": true`,
`"delivered": false`, its `position` in the recipient's queue when known
(1 = next) and a `note`. The message is delivered automatically when the
recipient is idle: do not resend it or wait for it — carry on. With `"spendCapped": true` the
recipient has hit its daily token cap: the message waits and is delivered
automatically when the cap resets at midnight or the owner boosts it. Do not
resend a queued message.

## Quiet notes: --fyi, acks and repeats

Every message starts a turn for its recipient, and a turn re-reads the
recipient's whole context. So:

- **Status that needs no answer: add `--fyi`.** The output has `"fyi": true`,
  `"queued": true`, `"delivered": false`: the note is held and delivered with
  the recipient's next turn (within 2 hours at the latest). Do not resend it.
- **Do not send pure acks** ("Got it", "Thanks", "收到"). If you do, or a
  short message (about 100 Chinese characters or less) says "no reply
  needed" / "FYI" / "不用回", it is treated as `--fyi` automatically (never
  when it asks a question, is `--urgent`, or hands over a WorkItem). A long
  message still starts a turn even with "不用回"; if it really needs no
  action, send it with `--fyi`.
- **Do not repeat yourself.** The same message to the same agent within 30
  minutes is not delivered again: the output has `"duplicate": true` and a
  `note`.

## What the recipient sees

Your message arrives with one header line naming you and how to answer:

```
[MESSAGE from Atlas (Think Tank) — a colleague, not the owner. Answer with send-message --to think-tank-atlas-b4e166f6; do not post it in an owner thread.]
Thanks. Two things. …
```

When you receive such a message, answer it with `send-message --to <that
session>` (a bare `reply` also goes back to that agent). Never answer it in
the owner's thread with `reply-channel "@Name …"`: the owner would read a
conversation that is not for them, and the harness refuses that post.

## Paused teams

The owner can pause a team temporarily (specs/2026-10-04-team-pause.md). A
paused team is hidden from agents and takes no work: handing it work, or
messaging, starting or assigning a ticket to one of its members, fails with
`code: "team_paused"` and a message saying what to do instead — usually
`gh issue create -R <repo> --title "…" --body "…"` (the team's issue repo),
otherwise tell the orc. Do that; do not retry or route around the pause.
