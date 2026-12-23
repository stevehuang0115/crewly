---
name: Move Team Member
description: "Move an existing agent from one team to another, keeping its session name, memory and open work. Not for moving a whole team to another machine (that is move-team)."
version: 1.0.0
category: management
skillType: claude-skill
assignableRoles:
  - orchestrator
triggers:
  - move team member
  - move agent to another team
  - transfer member
  - split the team
  - 调到另一个团队
tags:
  - team
  - management
  - members
execution:
  type: script
  script:
    file: execute.sh
    interpreter: bash
    timeoutMs: 30000
---

# Move Team Member

Move one agent to another team of this machine. Use it when the owner
reorganises teams ("move Nova to Growth", splitting a team in two). It is the
same agent afterwards: same session name, memory, name, role and model
settings. Never delete a member and add a new one to do this: the new one has
no memory and no history.

## Usage

```bash
bash config/skills/orchestrator/move-team-member/execute.sh --member Nova --to Growth
# the name is on two teams: say which one it leaves (or pass the session name)
bash config/skills/orchestrator/move-team-member/execute.sh --member Kai --from Core --to Growth
# make it the lead of the target team too
bash config/skills/orchestrator/move-team-member/execute.sh --member Wren --to Studio --as-lead
# JSON form
bash config/skills/orchestrator/move-team-member/execute.sh '{"member":"core-nova-1a2b3c4d","to":"Growth"}'
```

## Parameters

| Parameter | Required | Description |
|-----------|----------|-------------|
| `--member` / `member` | Yes | Session name, member id or name |
| `--to` / `to` | Yes | Target team name or id (it must exist) |
| `--from` / `from` | No | Source team, when the name is not unique |
| `--as-lead` / `asLead` | No | Make the agent THE lead of the target (same effect as `set-team-lead`) |
| `--co-lead` / `coLead` | No | Make the agent one more lead of the target and keep the leads it has |
| `--reports-to` / `reportsTo` | No | A member of the target team the agent reports to (name, session or id). Not with `--as-lead` |
| `--allow-lead` / `allowLead` | No | Move the source team's lead anyway |

## Into a new team

Create the team empty, then move people in. Give it its project, so the moved
agent starts in the right folder:

```bash
bash config/skills/orchestrator/create-team/execute.sh '{"name":"Studio","members":[],"projectIds":["<project id>"]}'
bash config/skills/orchestrator/move-team-member/execute.sh --member Wren --to Studio --as-lead
```

## Moving several agents

Move them one after the other and do **not** restart, stop or start any agent
in between. Starting an agent writes its team's config, and that write must
not race the next move.

1. Move every agent (one call each; a `member_busy` one waits until it is idle).
2. Check both teams list each agent exactly once, in the right team:
   `curl -s "${CREWLY_API_URL:-http://localhost:8787}/api/teams/members-in-two-teams"`
   must answer `"members": []`, and `get-team-status` for each team shows the expected members.
3. Only then restart the agents whose result said `restartRequired`.

## An agent listed in two teams

If a move stopped half-way (or `members-in-two-teams` names an agent), run the
same move again: from the team it should leave, to the team it should be in.
The call sees the agent is already in the target and finishes the move
(`"resumed": true`): it takes it out of the source and brings its records
over. **Never delete one of the two entries** — deleting a member stops its
session and removes its agent files.

## What follows the agent

Its open work items, followups and watchers, cron tasks, open decision
questions, its open tickets (when the target team works on the same project),
saved prompt and session restore record. The old team keeps its own schedules
and its history. It no longer reports to anyone on the old team, and nobody
there reports to it.

## Refusals (nothing changes)

| `code` | What to do |
|--------|------------|
| `member_busy` | It is working or starting up. Wait until it is idle, or stop it, then move. |
| `member_is_lead` | A co-lead moving to lead the target (`--as-lead`) needs no other flag while the old team keeps a lead. Otherwise give the old team another lead first (`set-team-lead`). Use `--allow-lead` only when the owner wants that team left without one, or is moving its lead on purpose. A target that already names the member lead needs no flag. |
| `member_is_temporary` | Temporary members belong to the team that asked for them. |
| `same_team` | Nothing to move: it is already on that team only. |
| `already_in_target` | The target has a *different* entry with the same member id or session name. Nothing was changed. Do not delete either entry; tell the owner, who compares the two entries in the team configs. (The *same* agent listed in both teams is not refused: the move is finished, see above.) |
| `target_not_found`, `target_archived` | Create or restore the target team first. |
| `orchestrator` | The orchestrator and its team cannot be moved. |
| `invalid_parent` | `--reports-to` must name a member of the target team, and is not used with `--as-lead`. |

## Output

JSON with `member`, `from`, `to`, `updated` (the ids changed), `warnings`,
`leadOfTarget`, `restartRequired`, `resumed` and a one-line `summary`. Read the warnings and act on them.
When `restartRequired` is true the running session still has the old team's
context: restart the agent (`stop-agent`, then `start-agent` with the new team
id) — after all the moves of this reorganisation are done and checked, not
between them. Tell the owner in one line who is on which team now. Only the owner and
the orchestrator may move members; an agent calling this gets 403.
