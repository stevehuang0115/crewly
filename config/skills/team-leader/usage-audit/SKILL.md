---
name: Usage Audit
description: Find the tokens your team should not have spent (wakes that changed nothing, acknowledgements, FYIs that still woke someone, duplicates, long hand-off chains, status relayed around a shared file, a hub member, oversized context), with concrete proposals split into how stages hand off (yours, update-team-norm) and which stages exist (the owner's, ask-owner). --adopt records a change so later audits show its effect. A lead sees only its own team.
version: 1.1.0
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

# After writing a proposal as a team norm: record it (by proposal id, or every proposal under a norm id)
bash execute.sh --adopt status-relay:otto-wren:publish-queue
bash execute.sh --adopt colleague-messages

# You reverted the norm: forget it
bash execute.sh --unadopt status-relay:otto-wren:publish-queue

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
| `status-relay` | short messages that point at or report state a shared file already holds (see below) | requests: the wake, plus the whole turn of every report sent back, minus the scheduled checks; reports alone: the whole turn |
| `context-size` | context per model call above 150k, and compaction continuations | the context above 150k |

**Coordination** (`coordination`): every sender → recipient edge (messages, tokens), the **hub** (a member in more than half of the team's colleague messages, with its share; named only with at least 20 messages among 3+ members), colleague messages and tokens per completed work item, and the status-relay totals. The `status-relay` finding lists its messages grouped by edge and by file (`groups.byEdge`, `groups.byFile`).

**Status relay — the rule.** A colleague message counts only when ALL hold: it is at most 400 characters; it reports no problem (fail, error, blocked, reject, why, 失败, 报错, 问题, 打回 …); it uses queue / publish / review / status wording (入队, 队列, 请发, 已发, 复核, 已改, 已记, 第 N 行, queued, published, second review, updated, row N …); and it names a repo file (`*.md`, `*.json`, `*.jsonl`, `*.yaml`, `*.csv`, `*.txt`, not inside a URL) or uses queue / publish / review wording with a commit hash or a row number. Queue and status files group by name (every day's `publish-queue.md` is one); review requests group by folder. Examples: "队列行已在 2026-12-05/publish-queue.md（第 2 行），请发。", "已发：0fa159f4…队列行已改，live.md 已记", "second review please: …/h1b.md, sha 3f9e2a1". Review comments, briefs and problem reports are never counted.

Per pair of members, the member asked to act on a file gets one proposal naming the edge, the file and the numbers, e.g. *"Otto gets 105 'queued / please publish' messages from Wren about publish-queue.md (93M), and sends back 110 'published / live' reports … Have Otto check publish-queue.md on a schedule (schedule-check every 30 min) and publish what is listed there; Wren records each item in publish-queue.md and stops messaging per item; Otto records results there instead of reporting back. No stage, review or gate changes."* A proposal is made only when it saves more than the checks cost. A hub gets "route routine hand-offs directly between the two stages instead of through the hub".

Plus: tokens per prompt kind (`byKind`), per member (average context, wakes, compactions), the busiest work items (messages, hops, owner skills they mention), cost per deliverable (team tokens per completed work item and per closed ticket — the ledger `usage-report` uses), and the last 24 hours against the 7-day daily average (`trend.jump` when above 2x).

Findings overlap; `flaggedMessageTokens` counts each flagged turn once. Examples are cut to 160 characters with secrets removed. Members on other runtimes (Codex, Gemini) have no Claude Code transcript and are not covered.

## Who decides what

- **Which stages exist is the owner's rule:** who writes, who reviews, who must approve or publish, and every quality gate. Removing, merging or skipping a stage, a review or a gate goes to the owner (`proposals.askOwner`).
- **How stages hand off is yours:** a message or a shared queue / review file plus a scheduled check, batching, who is notified, a direct hand-off instead of one through a hub, no status reports back per item. This holds even when the pipeline itself is an owner skill (e.g. `ce-posts-write`), as long as no stage, review or gate is removed or skipped. These come as `proposals.teamLead`.

When unsure whether a change removes a stage or only changes how it hands off, treat it as the owner's.

## Acting on it

- `proposals.teamLead` — each has an `id`, a `normId`, `estimatedSavingTokens` and `savingBasis`. For each you agree with: write it with `update-team-norm` under its `normId`, tell the team once, then record it with `--adopt <id>` (or `--adopt <normId>` for every proposal under that norm).

  ```bash
  bash {{AGENT_SKILLS_PATH}}/core/update-team-norm/execute.sh '{"normId":"handoff-publish-queue","title":"Publish queue hand-off","append":"true","content":"Otto checks publish-queue.md every 30 minutes (schedule-check) and publishes what is queued; Wren records rows there and does not message per row; Otto records results in live.md and does not report back. (usage audit, week of 12/3: 93M tokens of per-row messages)"}'
  bash execute.sh --adopt status-relay:otto-wren:publish-queue
  ```

- `proposals.askOwner` — changes to which stages exist. **Never change an owner-set rule yourself**, not even through a team norm. Ask with one `ask-owner` card (written in the owner's language) that names the change and the estimated saving, and offers keeping it as is:

  ```bash
  bash {{AGENT_SKILLS_PATH}}/core/ask-owner/execute.sh --question "After the second review, may a small fix go live without the whole release chain again? It took 311 messages last week; each step dropped saves about 7M tokens" \
    --option "Yes — small fixes go straight out" --option "Keep it as is" --default wait
  ```

  `ownerSkills` lists the owner's skills a busy work item mentions.

## Follow-ups

`--adopt` stores, in your team's private data on this machine (`~/.crewly/teams/<teamId>/usage-audit-adoptions.json`), the proposal, the measure it targets (its finding, or its edge and file), the measure's daily tokens over the audit window (the baseline), its norm id and the date. Only the team's lead, the owner or the orchestrator can write it. Every later audit lists `followUps` ("Adopted changes" in `--text`): baseline vs now per day and the change. **WORSE** (more than 10% up) means the norm did not help: revert or revise it, then `--unadopt` it. A window that starts before the adoption is marked, since part of it is the old behaviour.

## When it runs

Crewly reminds you; you do not set a reminder yourself (remove an old `[USAGE AUDIT]` schedule-check if you had one).

- **Weekly**, a `[USAGE AUDIT]` message: run `--since 7d --text`, act on it as above, and check the follow-ups.
- **On a jump**, a `[USAGE AUDIT] jump` message with the numbers when your team's last 24 hours used more than 2x its 7-day daily average: run `--since 24h` and `--since 7d` and compare.
- A reminder that arrives while you are stopped waits for your next start.

After acting, send the owner **one short line** with `reply` — what you changed and its measured effect from the follow-ups, in plain words (e.g. "Publishing now runs from the queue file instead of per-row messages; that relay fell from 23M to 4M tokens a day."). If nothing changed, send nothing.

The owner turns the reminders off in Settings → General ("Weekly usage audit for team leads").

## Output

JSON: `summary`, `team`, `window`, `coverage`, `totals`, `byKind`, `flaggedMessageTokens`, `findings[]` (`id`, `title`, `metric`, `count`, `tokens`, `share`, `examples[]`), `proposals` (`teamLead[]`, `askOwner[]`, each with `id`, `action`, `estimatedSavingTokens`, `savingBasis`, `normId` or `ownerSkills`), `followUps[]`, `coordination` (`edges`, `hub`, `perDeliverable`, `statusRelay`), `statusRelay` (`byEdge`, `byFile`), `agents[]`, `workItems[]`, `deliverables`, `trend`, `notes`. `--text` prints only `summary`. `--adopt` / `--unadopt` print what was recorded or removed.
