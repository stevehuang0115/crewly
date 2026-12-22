---
name: Install Skill
description: Install a skill (and the system tools, models and Python packages it declares) as a background job. Returns a job id at once; you get a [SKILL INSTALLED] / [SKILL INSTALL FAILED] message when it ends. Official skills install without asking; third-party ones need the owner's yes in chat first.
version: 1.0.0
category: automation
skillType: claude-skill
assignableRoles:
  - "*"
triggers:
  - install skill
  - set up skill
  - needsSetup
  - missing dependency
tags:
  - skills
  - marketplace
  - install
  - setup
  - auto-install
execution:
  type: script
  script:
    file: execute.sh
    interpreter: bash
    timeoutMs: 60000
---

# Install Skill

Use after `find-skill`, or when a skill answered `"needsSetup": true, "skill": "<id>"`.

```bash
bash {{AGENT_SKILLS_PATH}}/core/install-skill/execute.sh --id transcribe-audio --resume "transcribe the voice message Steve sent in #general"
```

It returns immediately:

```json
{"success":true,"jobId":"3f9c1a2b","skillId":"transcribe-audio","state":"running","official":true,
 "estimatedMinutes":6,"willNotify":["crewly-dev-1"],
 "next":"Installing transcribe-audio in the background (about 6 min). Tell the user now…"}
```

or `{"success":true,"state":"already-ready","executePath":"…"}` — use the skill now.

## The flow

1. Tell the user in **one line** that you are installing it and roughly how long it
   takes ("I can't read audio yet — installing the transcription skill, about 6 min.").
2. Run `install-skill`. Pass `--resume` with what you were doing; it comes back to you.
3. When `[SKILL INSTALLED] …` arrives, tell the user it's ready and **do the original
   task right away**. On `[SKILL INSTALL FAILED] …`, tell the user plainly what is
   missing and the fix the message gives (e.g. a command the owner must run).

Never answer "X is not installed" and stop.

## Trust

- **Official** (bundled with Crewly, or published by the Crewly Team in the official
  registry): installs without asking, including the system dependencies it declares.
- **Third-party**: run the same `install-skill --id <id>`. Crewly downloads it without
  running anything, checks it (who published it, what its code touches, what its setup
  would run, risky commands, how many files were read) and puts the result on a card for
  the owner. You get `"state":"waiting_for_owner"` with the `verdict` and the card id.
  Nothing is installed yet.
  - **Do not ask the owner again in chat and do not retry.** Say in one line that the
    skill waits for their OK on the card, and carry on with what does not need it.
  - You get `[SKILL INSTALLED] …` when they allow it and its setup is done, or
    `[SKILL NOT INSTALLED] …` when they decline or do not answer; follow that message.
  - `reason: owner_declined`: the owner said no to exactly this version. Do not ask again.
  - A `block` verdict cannot be allowed from the card; only the owner can install it, from
    the machine. Do not try to work around it.
  - Only a third-party skill that is already on this machine with its setup missing still
    uses the old rule (`reason: owner_approval_required`): ask the owner in chat, then
    `--approved-by-owner --owner-said "<their words>"`.

## From any GitHub repo

A skill someone published on GitHub (a folder with a `SKILL.md`, often with `scripts/` next
to it) installs with `--repo`:

```bash
bash {{AGENT_SKILLS_PATH}}/core/install-skill/execute.sh --repo anthropics/skills/skills/pdf@main
bash {{AGENT_SKILLS_PATH}}/core/install-skill/execute.sh --repo https://github.com/owner/repo/tree/main/skills/x
```

- It is **always third-party**. First run `find-skill`: if an existing skill covers the need,
  use or extend that one instead.
- **It is checked before it is installed.** Crewly downloads the folder without running
  anything, checks it (who published it, what its code touches, risky commands, how many
  files were read) and puts the result on a card for the owner. You get
  `"state":"waiting_for_owner"` with the `verdict` and the card id. Nothing is installed yet.
- **Do not ask the owner again in chat and do not retry.** Say in one line that the skill
  waits for their OK on the card, and carry on with what does not need it. You get
  `[SKILL INSTALLED] …` when they allow it, or `[SKILL NOT INSTALLED] …` when they decline
  or do not answer; then follow that message.
- `reason: owner_declined` means the owner said no to exactly this version: do not ask again.
- A `block` verdict (it claims to be a brand's own and is not, or its code reads stored
  logins and sends data out) cannot be allowed from the card; only the owner can install it,
  from the machine. Do not try to work around it.
- The whole folder is installed at one commit (recorded with a checksum in
  `.crewly-source.json`). The owner's yes is for that content only: a newer version is
  checked and asked about again.
- Once installed, read the `SKILL.md` and any script it ships before the first run. A skill
  with no `execute.sh` is instructions: read its `SKILL.md` and follow it.

Progress: `GET /api/skill-setup/jobs/<jobId>`. Setup log: `~/.crewly/logs/skill-setup/<id>.log`.
