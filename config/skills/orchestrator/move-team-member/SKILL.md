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
| `same_team`, `already_in_target` | Nothing to move, or the target already lists it. |
| `target_not_found`, `target_archived` | Create or restore the target team first. |
| `orchestrator` | The orchestrator and its team cannot be moved. |
| `invalid_parent` | `--reports-to` must name a member of the target team, and is not used with `--as-lead`. |

## Output

JSON with `member`, `from`, `to`, `updated` (the ids changed), `warnings`,
`leadOfTarget`, `restartRequired` and a one-line `summary`. Read the warnings and act on them.
When `restartRequired` is true the running session still has the old team's
context: restart the agent (`stop-agent`, then `start-agent` with the new team
id). Tell the owner in one line who is on which team now. Only the owner and
the orchestrator may move members; an agent calling this gets 403.
