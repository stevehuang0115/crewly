---
name: Create Cron Task
description: Create a recurring cron task that sends work to an agent on a schedule.
version: 1.1.0
category: scheduling
skillType: claude-skill
assignableRoles:
  - orchestrator
triggers:
  - create cron
  - schedule recurring
  - add cron task
tags:
  - cron
  - scheduling
  - automation
execution:
  type: script
  script:
    file: execute.sh
    interpreter: bash
    timeoutMs: 15000
---

# Create Cron Task

Create a recurring cron task in the Crewly backend. The cron evaluator runs every 60 seconds and sends `taskDescription` as a message to the `targetAgent` when the cron expression matches.

## Usage

```bash
bash {{ORCHESTRATOR_SKILLS_PATH}}/create-cron/execute.sh '{"cronExpression":"0 9 * * 1-5","timezone":"Asia/Shanghai","targetAgent":"agent-session","targetTeamId":"team-uuid","taskDescription":"Generate daily standup report"}'
```

## Parameters

| Parameter | Required | Description |
|-----------|----------|-------------|
| `cronExpression` | Yes | Standard 5-field cron expression (minute hour day month weekday) |
| `timezone` | No | IANA timezone (default: UTC). Examples: `Asia/Shanghai`, `America/New_York` |
| `targetAgent` | Yes, unless `workflow` is given | Session name of the agent to receive the task |
| `targetTeamId` | Yes | Team ID the agent belongs to (with `workflow`: the team that runs it) |
| `taskDescription` | Yes, unless `workflow` is given | The task message sent to the agent when cron fires |
| `workflow` | No | `{"id":"<workflow id>","inputs":{"<input id>":"<value>"}}`: the schedule starts this workflow for the team itself |

## Starting a workflow on a schedule

To run a workflow on a schedule, give `workflow` instead of writing a prompt that asks an agent to run it. Crewly then starts the run when the time comes, with no agent in between:

```bash
bash {{ORCHESTRATOR_SKILLS_PATH}}/create-cron/execute.sh '{"cronExpression":"0 9 * * 1-5","timezone":"America/New_York","targetTeamId":"team-uuid","workflow":{"id":"content-workflow","inputs":{"topic":"the topic of the day"}}}'
```

- Check first that the team can run it: `crewly workflow fit <id> --team <teamId>`.
- A slot is passed over while the run this schedule started before is still going (`lastSkipReason: workflow_still_running`).
- When the run cannot start (team not ready, a required input missing, no such workflow), the owner is told and the reason is kept on the schedule as `lastSkipReason`.
- The id of the run started last is kept as `lastWorkflowRunId`.

## Cron Expression Examples

| Expression | Meaning |
|------------|---------|
| `0 9 * * 1-5` | 9:00 AM weekdays |
| `*/30 * * * *` | Every 30 minutes |
| `0 0 * * 0` | Midnight every Sunday |
| `0 8,17 * * *` | 8 AM and 5 PM daily |

## Notes

- The cron evaluator auto-starts offline agents before delivering the task
- Tasks are stored in `~/.crewly/teams/{teamId}/cron-tasks.json`
- Created tasks are enabled by default
