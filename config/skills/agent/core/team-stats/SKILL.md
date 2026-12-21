---
name: Team Stats
description: Numbers Crewly has recorded about a team's own work - tasks finished per day and how often the owner had to answer a decision card - for the last N days against everything on record before. Use it before asking the owner for a before/after number, a start date or "how much do we get done".
version: 1.0.0
category: monitoring
skillType: claude-skill
assignableRoles:
  - orchestrator
  - team-leader
  - developer
  - qa
  - tpm
  - designer
  - ux-designer
  - frontend-developer
  - backend-developer
  - fullstack-dev
  - qa-engineer
  - product-manager
  - architect
  - generalist
  - sales
  - support
  - researcher
  - content-strategist
  - auditor
  - ops
triggers:
  - team stats
  - how many tasks did we finish
  - before and after numbers
  - how often did the owner step in
tags:
  - monitoring
  - team
  - stats
execution:
  type: script
  script:
    file: execute.sh
    interpreter: bash
    timeoutMs: 15000
---

# Team Stats

What Crewly itself recorded about a team's work. Run it before you ask the owner for a number about
the team: a before/after comparison, when the team started, how much it finishes, how often the owner
steps in.

```bash
bash execute.sh                     # your own team, last 30 days against before
bash execute.sh --days 7            # last 7 days against before
bash execute.sh --team Marketing    # another team, by name or id
```

Output:

```json
{
  "success": true,
  "stats": {
    "team": { "id": "t1", "name": "Marketing", "createdAt": "2026-09-01T17:00:00.000Z" },
    "recent": { "from": "2026-11-21", "to": "2026-12-20", "days": 30, "tasksFinished": 212, "tasksPerDay": 7.1, "ownerAnswers": 41, "ownerAnswersPerTask": 0.21, "ratioFrom": "2026-11-23" },
    "before": { "from": "2026-10-10", "to": "2026-11-20", "days": 42, "tasksFinished": 96, "tasksPerDay": 2.3, "ownerAnswers": 0, "ownerAnswersPerTask": null, "ratioFrom": null },
    "byMonth": [{ "month": "2026-10", "tasksFinished": 40, "ownerAnswers": 0 }],
    "records": { "tasksFrom": "2026-10-10", "ownerAnswersFrom": "2026-11-20" },
    "notes": ["…"]
  }
}
```

How to use the numbers:

- **Read `notes` and `records` first.** They say what is counted and since when. Old records are
  dropped (decision cards after about 30 days), so `before` can be thin. `ownerAnswersPerTask` counts
  from `ratioFrom` (the first day with card records, when that is later than the period's first day)
  and is `null` when cards cover less than half of a period. Do not fill a `null` with a guess.
- `ownerAnswers` counts answered decision cards only. The owner's chat messages are not in it, so say
  "at least".
- Crewly does not record the owner's hours. Never turn these counts into "2 hours down to 20 minutes".
  If a claim needs hours, that part is the owner's to give: ask for that one number, and show what you
  measured.
- When you put a number in front of the owner or in a draft, say where it comes from and the dates it
  covers ("Crewly's task records, Nov 21 to Dec 20").
