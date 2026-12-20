---
name: Create Skill
description: Write a new skill for your team (a reusable procedure, with or without a script) and check it. It first looks for an existing skill that covers the same need and refuses to add a near-copy; use or extend that one instead. Use when the same work keeps being done by hand, or the team retro names repeated work with no skill.
version: 1.0.0
category: automation
skillType: claude-skill
assignableRoles:
  - "*"
triggers:
  - create skill
  - write a skill
  - new skill
  - make this reusable
  - check skill
tags:
  - skills
  - authoring
  - marketplace
execution:
  type: script
  script:
    file: execute.sh
    interpreter: bash
    timeoutMs: 90000
---

# Create Skill

A skill is a folder with a `SKILL.md` (when to use it, the steps, the checks) and, when
the work can be scripted, an `execute.sh` with an `execute.test.sh`. Skills you create are
saved at `~/.crewly/skills/<id>`, listed for every agent on this machine, and shown in the
dashboard.

## Before you create one

**Fewer, better skills.** A team with a skill for every task ends with near-copies nobody
can choose between. So:

1. Run `find-skill --query "<the need>"`. If a skill covers it, use it.
2. If a skill covers most of it, **extend that skill** (add the missing case to its
   `SKILL.md` or script) rather than adding a second one.
3. Create a new skill only for work that has been done the same way several times and
   that no existing skill can absorb.

`create-skill` enforces this: when an existing skill overlaps, it answers
`reason: overlap` with the list. Go on only with `--new-because "<which you looked at and
why extending it does not work>"`; the reason is recorded with the skill.

## Usage

```bash
# Instructions only (most skills)
bash {{AGENT_SKILLS_PATH}}/core/create-skill/execute.sh --name "Weekly Report" \
  --description "How the team writes the weekly report: sources, format, who reviews. Use every Friday or when the owner asks for the week's summary." \
  --tags report,weekly

# With a script and its test
bash {{AGENT_SKILLS_PATH}}/core/create-skill/execute.sh --name "Resize Images" --id resize-images --script \
  --description "Resize a folder of images to the sizes the site needs. Use before uploading article images."

# After writing the real content: lint, run its tests, scan it
bash {{AGENT_SKILLS_PATH}}/core/create-skill/execute.sh --check weekly-report
```

Options: `--name`, `--description` (what it does AND when to use it; agents pick skills by
it), `--id` (kebab-case; needed when the name is not in latin letters), `--category`,
`--tags a,b`, `--triggers "x,y"`, `--script`, `--new-because "…"`, `--check <id>`.

## After scaffolding

1. Replace every `TODO` with the real steps, as the work was actually done.
2. Never write a credential into the skill: read it from the environment.
3. Run `--check <id>` until `ok: true`. Errors: missing fields, leftover `TODO`, a script
   syntax error, failing tests, a credential in a file. Warnings (risky commands) must be
   read, and removed where they are not needed.
4. Sharing it beyond this machine is the owner's decision: ask, then use
   `marketplace-publish`.
