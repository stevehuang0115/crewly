---
name: Usage Audit
description: Find the tokens your team should not have spent (colleague messages that changed nothing, acknowledgements, FYIs that still woke someone, duplicate deliveries, long hand-off chains, oversized context), with numbers and proposals split into what the team lead changes itself (update-team-norm) and what the owner decides (ask-owner). Read-only; a lead sees only its own team.
version: 1.0.0
category: monitoring
skillType: claude-skill
assignableRoles:
  - team-leader
triggers:
  - usage audit
  - where are we wasting tokens
  - why did our usage jump
  - token waste
  - weekly usage audit
tags:
  - usage
  - tokens
  - waste
  - audit
  - norms
execution:
  type: script
  script:
    file: execute.sh
    interpreter: bash
    timeoutMs: 180000
---

# Usage Audit

`usage-report` says how many tokens went to which team, agent or ticket. This says which of them were waste, and what to change.

Every turn of every member's Claude Code transcript is charged to the prompt that started it (an owner message, a dispatched work item, a harness notice, a compaction summary, or a message from a colleague). Colleague messages are then checked for the patterns that cost the most in the owner's own audit, where they woke agents for about 40% of all tokens and every wake re-read about 200k of context.

## Usage

```bash
# Your team, last 7 days, short text
bash execute.sh --since 7d --text

# Full JSON (findings, examples, members, work items, deliverables, trend)
bash execute.sh --since 3d

# The owner or the orchestrator name a team; a team lead may only name its own
bash execute.sh --since 3d --team CE --text
```

`--since` takes `24h`, `3d`, `1w` or a date (at most 31 days). `--until` ends the window early. Reports are cached for 5 minutes.

## What it measures

| Finding | Counted | Saving estimated as |
|---|---|---|
| `colleague-wakes` | every turn started by another agent's message | (context only) |
| `noop-wakes` | the recipient answered in one model call without a tool | the whole turn |
| `ack-replies` | 收到 / 好的 / Got it / Thanks …, at most 80 characters | the whole turn |
| `no-reply-wakes` | says FYI, 不用回, 无需再做, "no reply needed" — and still woke the recipient | the whole turn |
| `duplicate-deliveries` | the same text delivered again to the same agent | the whole turn |
| `batchable-messages` | a second message to the same colleague within 30 minutes, with no reply in between | the first model call (the wake) |
| `handoff-chains` | messages on one work item beyond 2 per sender → recipient hop | the first model call (the wake) |
| `context-size` | context per model call above 100k, and compaction continuations | the context above 100k |

Plus: tokens per prompt kind (`byKind`), per member (average context, wakes, compactions), the busiest work items (messages, hops, owner skills they mention), cost per deliverable (team tokens per completed work item and per closed ticket — the ledger `usage-report` uses), and the last 24 hours against the 7-day daily average (`trend.jump` when above 2x).

Findings overlap; `flaggedMessageTokens` counts each flagged turn once. Examples are cut to 160 characters with secrets removed. Members on other runtimes (Codex, Gemini) have no Claude Code transcript and are not covered.

## Acting on it

Proposals come split by who may change them:

- `proposals.teamLead` — how your team communicates and hands off: acknowledgements, FYIs (`send-message --fyi` where your Crewly has it), batching review comments, one status message per stage, keeping context small. These are yours: write them down with `update-team-norm`, using the proposal's `normId`, and tell the team once.

  ```bash
  bash {{AGENT_SKILLS_PATH}}/core/update-team-norm/execute.sh '{"normId":"colleague-messages","title":"Colleague messages","append":"true","content":"No acknowledgement messages: silence means received. ... (usage audit, week of 11/30: 141M tokens on wakes that changed nothing)"}'
  ```

- `proposals.askOwner` — anything that changes a pipeline, skill or rule the owner set: the stages of an owner skill's writing / review / release flow, who must review or release, when a release restarts. **Never change an owner-set rule yourself**, not even through a team norm. Ask with one `ask-owner` card (written in the owner's language) that names the change and the estimated saving, and offers keeping it as is:

  ```bash
  bash {{AGENT_SKILLS_PATH}}/core/ask-owner/execute.sh --question "After the second review, may a small fix go live without the whole release chain again? It took 311 messages last week; each step dropped saves about 7M tokens" \
    --option "Yes — small fixes go straight out" --option "Keep it as is" --default wait
  ```

  When unsure whether a rule is the owner's or your team's, treat it as the owner's. `ownerSkills` lists the owner's skills a busy work item mentions.

## When to run it

- Weekly. Set the reminder once (if you have none yet):
  `bash {{TL_SKILLS_PATH}}/schedule-check/execute.sh '{"minutes":10080,"recurring":true,"message":"[USAGE AUDIT] Weekly: run usage-audit --since 7d --text and act on it"}'`
- When the owner, a usage report or the audit's own `trend.jump` says the team's daily usage jumped: run it with `--since 24h` and `--since 7d` and compare.

## Output

JSON: `summary`, `team`, `window`, `coverage`, `totals`, `byKind`, `flaggedMessageTokens`, `findings[]` (`id`, `title`, `metric`, `count`, `tokens`, `share`, `examples[]`), `proposals` (`teamLead[]`, `askOwner[]`, each with `action`, `estimatedSavingTokens`, `savingBasis`, `normId` or `ownerSkills`), `agents[]`, `workItems[]`, `deliverables`, `trend`, `notes`. `--text` prints only `summary`.
