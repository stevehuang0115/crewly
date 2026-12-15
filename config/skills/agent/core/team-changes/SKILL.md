---
name: Team Changes
description: The record of every change your team made to its SOPs and norms, with why it was made and what it was meant to improve. List them, record that one worked (keep), take one back (revert), or retire an SOP or norm the team no longer needs. Use in the team retro, and whenever a rule or procedure turns out not to help.
version: 1.0.0
category: system
skillType: claude-skill
assignableRoles:
  - "*"
triggers:
  - revert sop
  - revert norm
  - undo team change
  - retire norm
  - retire sop
  - team changes
tags:
  - system
  - sops
  - norms
  - team
execution:
  type: script
  script:
    file: execute.sh
    interpreter: bash
    timeoutMs: 15000
---

# Team Changes

Your team improves itself: it may change its own SOPs and norms without asking the
owner. The other half of that freedom is that every change is **checked a week later
and taken back when it did not help**.

`update-sop` and `update-team-norm` record each change here with its `reason` and its
`watch` (what to look at to know it worked) and keep the version they replaced. The
nightly team retro lists changes that are a week old and still have no verdict.

## Actions

| Action | Parameters | What it does |
|--------|------------|--------------|
| `list` (default) | `days` (default 30) | Changes of the period, each with its reason, watch, age and verdict. |
| `keep` | `changeId`, `reason` | Records that the change worked. `reason`: the number you looked at, before and after. |
| `revert` | `changeId`, `reason` | Puts back the version from before the change (removes the file when the change created it). |
| `retire` | `kind` (`sop` or `norm`), `id`, `reason` | Removes an SOP or norm. For an SOP in a category, `id` is `category/sop-id`. Undo with `revert`. |

All take `teamId` or `sessionName` when the team cannot be resolved from your session.

## Rules

- **A week, then a verdict.** Do not judge a change on one day. After about a week,
  look at its `watch` and record `keep` or `revert`. "It did no harm" is not a reason
  to keep a rule nobody needed: revert it.
- **Fewer, better.** Before adding a norm, look for one to extend. A team stops reading
  a long list; `update-team-norm` refuses a new norm past the limit until one is merged
  or retired.
- **A rule that already exists but is not followed** is not fixed by a second rule.
  Find out why it was skipped, and change or retire the first one.
- A file that was changed again after a change cannot be reverted past the later
  change: revert the later one first.

## Examples

```bash
bash {{AGENT_SKILLS_PATH}}/core/team-changes/execute.sh '{"action":"list","days":14}'
bash {{AGENT_SKILLS_PATH}}/core/team-changes/execute.sh '{"action":"keep","changeId":"c-20261214-091500-1a2b","reason":"Tasks sent back with no reason: 2 the week before, 0 this week."}'
bash {{AGENT_SKILLS_PATH}}/core/team-changes/execute.sh '{"action":"revert","changeId":"c-20261214-091500-1a2b","reason":"Send-backs unchanged (3 before, 3 after) and two members said the extra step slowed hand-offs."}'
bash {{AGENT_SKILLS_PATH}}/core/team-changes/execute.sh '{"action":"retire","kind":"norm","id":"old-handoff","reason":"Merged into the delegation norm."}'
```

## Output

JSON. `list`: `{ success, count, changes: [{ id, at, kind, target, action, by, reason, watch, verdict, ageDays }] }`.
Others: `{ success, action, changeId, ... }`.
