---
name: Team Goals
description: "Read your team's goals and their numbers, and record where a number is now. The owner follows them on the team's page."
version: 1.0.0
category: management
skillType: claude-skill
assignableRoles:
  - "*"
triggers:
  - team goals
  - okr progress
  - key result
  - 团队目标
  - 目标进度
tags:
  - goals
  - okr
execution:
  type: script
  script:
    file: execute.sh
    interpreter: bash
    timeoutMs: 30000
---

# Team Goals

The owner sets a team's goals on its page in Crewly. A goal can have results: numbers with a start, a target and where they are now.

- **Read** them before you plan work, so that you pick what moves them.
- **Record** a result when you have measured it. Only a number you read from a source (a dashboard, a database, a count); never an estimate.

Setting, changing and ending goals is the owner's. If a goal is unclear or out of reach, tell the owner.

## Examples

```bash
bash execute.sh --team 99b0c723-38e6-4366-aa79-57088493a8e5
bash execute.sh --team <team> --goal goal-1798234230757-uy988o --result <result> --value 640
```
