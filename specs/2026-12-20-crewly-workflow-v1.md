# Crewly Workflow v1: the format as built

> Version 2 of the format adds a required standard (what good is, stated before the work) and calibration of the verifier: see `specs/2026-12-28-crewly-workflow-standard.md`.

Date: 2026-12-20. Status: implemented (1.48.34). Skill references with a version, the skill states of the fit check and private project workflows were added after that release.

This is the format the code in this change reads. It follows the draft in
`specs/2026-12-20-crewly-workflow.md` (PR #1832) and the design document, with
the changes listed under "Differences from the draft". Where the two disagree,
the code follows this file.

## What a workflow is

One file, `workflow.yaml`, that says how several agents work together on one
kind of job: who does what, in which order, who accepts the work and at what
bar, what happens to rejected work, and when the run stops.

There is no new engine. Starting a run creates one Request, assigned to the
agent that breaks the job down, and sends that agent a brief written from the
file. The team then works the way it already does (delegate, report, verify).

## What Crewly checks and what the agents are told

Every rule the page and the CLI show carries one of two labels.

| Label | Meaning | Rules in v1 |
|---|---|---|
| Crewly checks | Code checks or acts on it | The team fits before a run starts. The time limit: when `stop.maxMinutes` is up and the request is still open, Crewly messages the decomposer once to stop and report. |
| The agents are told | Written into the brief; nothing checks it yet | The pass bar and tiers, reviewer independence, rework rounds and what goes back, the stall rule, human gates. |

The second group is the larger one. The UI says so on the page, so nobody
reads an instruction as a guarantee. Moving a rule from the second group to
the first is the work of later versions (see "Not in v1").

## The file

```yaml
schemaVersion: 1
id: content-production          # lower case, digits, -
name: Content production with a judge
description: One sentence.
version: 1.0.0
author: Crewly                  # optional
category: content               # optional
tags: [content]                 # optional

inputs:                         # what the person starting a run fills in
  - { id: topic, label: Topic card, type: text, required: true }
  - { id: platform, type: choice, required: true, options: [x-short-post, xhs-image-post] }
outputs:                        # what the run hands back
  - { id: draft, label: Draft that passed the bar, kind: file }

agents:                         # positions, filled by team members with that role
  - id: planner
    role: team-leader
    canDelegate: true
    count: 1                    # default 1
    needs:
      skills: [delegate-task]
      model: { tier: standard } # fast | standard | strong
      # connectors: [slack]     # shown as a note; not checked in v1
      # tools: [{ name: ffmpeg }]  # shown as a note; not checked in v1
      # runtime: claude-code    # or any
  - { id: writer, role: content-strategist, count: 2 }
  - id: judge
    role: content-strategist
    count: 2
    needs:
      skills:
        - content-judge                              # by id
        # - { id: content-judge, minVersion: "1.1" } # or with the oldest version that will do
      model: { tier: strong }

decomposer: planner             # who breaks the job down

steps:
  - id: plan
    agent: planner
    does: Split the topic card into one assignment per draft.
    consumes: [topic, platform]
    produces: [assignments]
    next: [write]
  - id: write
    agent: writer
    forEach: assignments        # once per item of something it consumes
    does: Write the draft.
    consumes: [assignments]
    produces: [draft]
    next: [judge]
  - id: judge
    agent: judge
    does: Score the draft.
    consumes: [draft]
    produces: [scorecard, topFixes]

verifier:                       # who accepts the work, and the bar
  agent: judge
  step: judge                   # the acceptance step, named once, here
  method: scored                # scored | checklist | human
  skill: content-judge          # the rubric lives in the skill
  scale: { min: 0, max: 100 }
  tiers:                        # must cover the scale with no gap or overlap
    - { id: keep-revising, below: 80, action: rework }
    - { id: to-owner, from: 80, below: 90, action: accept, then: human-gate }
    - { id: strong, from: 90, action: accept, then: human-gate, flag: top }
  independence: { notAuthor: true, reviewers: 2, noiseBand: 5 }

rework:                         # rejected work goes back to its author
  maxRounds: 3                  # required, 1 to 20
  carry: [scorecard, topFixes]  # what goes back with it
  onExhausted: escalate         # escalate | accept-best | fail
  escalateTo: planner

stop:
  maxMinutes: 240               # required; Crewly keeps this one
  stallMinutes: 30
  onStall: ask-decomposer       # ask-decomposer | report-owner | fail
  onFail: report-owner

humanGates:
  - { id: owner-approval, after: judge, who: owner, note: Nothing goes out without the owner's yes. }
```

The built-in example is `config/workflows/build-and-review/workflow.yaml`: it needs no skill that does not ship with Crewly, so it fits any install. The file above is the test fixture `backend/src/services/crewly-workflow/__fixtures__/workflows/content-production/workflow.yaml`.

A workflow folder in `~/.crewly/workflows` may be a link to a folder kept elsewhere.

## What the validator refuses

`crewly workflow validate <path>` and every load run the same checks. A file
with an error cannot be installed or run. The report says how many agents,
steps, tiers, skills and gates it examined, and a file where nothing was
examined fails.

- A missing header field, an unknown field, or a field that was removed (the
  message says where the rule lives now).
- A step done by an agent that is not declared; a step that consumes something
  no input or earlier step produces; `forEach` naming something the step does
  not consume; `next` pointing backwards or at a missing step; a step nothing
  leads to.
- A decomposer that is not declared, cannot delegate, or does not own the
  first step.
- A verifier that is also the decomposer; an acceptance step done by another
  agent; scored tiers that leave a gap or overlap on the scale;
  `then: human-gate` with no gate after that step; more reviewers than the
  verifier position has members.
- No `rework.maxRounds`; `rework.carry` naming something the acceptance step
  does not produce.
- No `stop.maxMinutes`; `stallMinutes` not below it.

## Where workflow files live

| Source | Folder | Label |
|---|---|---|
| Built in | `<crewly>/config/workflows/<id>/workflow.yaml` | Built in |
| Private to a project | `<project>/workflows/<id>/workflow.yaml` or `<project>/.crewly/workflows/<id>/workflow.yaml` | Private to a project |
| Installed by the owner | `~/.crewly/workflows/<id>/workflow.yaml` | On this machine |
| Shipped by a plugin | `~/.crewly/marketplace/plugins/<plugin>/workflows/<id>/workflow.yaml` | From the plugin |

On an id clash, built in wins over a project's, a project's over local, local
over plugin. A plugin's workflows are found by folder; `plugin.json` gets no
new field.

A private workflow stays in its project's own repository. Crewly reads it
where it is: nothing is copied and nothing is published. The projects are the
ones registered on this machine. A `workflow.yaml` in a project's `workflows`
folder that does not declare `schemaVersion` belongs to another tool and is
left out of the list.

## The fit check

Before a run, each position is compared with the chosen team:

- members with the position's role, and enough of them (`count`);
- when authors and reviewers come from the same role, enough members for
  every piece to get `reviewers` people who did not write it;
- the decomposer can delegate;
- each needed skill is usable (see "Skills: bundled or named");
- the runtime, when the position names one.

Model tier, connectors and tools are shown as notes and do not block a run.
The check reads only. It installs nothing and adds nobody.

## Skills: bundled or named

A workflow gets its skills in one of two ways. Both can be used in one file.

**Bundled.** A skill folder inside the workflow's own folder:

```
content-production/
  workflow.yaml
  README.md
  skills/
    content-judge/        a skill folder: SKILL.md, execute.sh or skill.json
      SKILL.md
      samples.md
```

Installing the workflow copies the whole folder, so the workflow works as
installed with nothing else to fetch. A run uses the bundled copy, also when
the machine has a skill with the same id: the workflow keeps the version it
was written against, and two workflows can carry different versions of one
skill without touching each other. The brief names each bundled skill's
folder and which positions use it. In the fit check a bundled skill is
`have` (found in: the workflow), or `outdated` when the file asks for a
newer `minVersion` than the copy states. A bundled skill no position needs
and the verifier does not use is a warning.

This is the way for a private workflow: the skill travels with the workflow
folder and is never uploaded or listed in the library. The cost is one copy
per workflow that carries it. A skill several workflows share and that
should change in all of them at once is better named than bundled.

**Named.** A skill that is not in the workflow's `skills/` folder is looked
for on the machine by id.

The fit check looks for each named skill in this order and reports one state:

1. The team's own projects (`skills/<id>`, `.claude/skills/<id>`,
   `.crewly/skills/<id>`), then `~/.crewly/skills/<id>`. Private skills live
   here, and a team's own copy wins over every other copy.
2. Skills shipped with Crewly and skills installed from the library.
3. Skills assigned to the member by role or by hand.
4. The Crewly library.

| State | Meaning | What the page offers |
|---|---|---|
| `have` | Found in 1 to 3, and new enough | Nothing to do |
| `outdated` | Found, but older than `minVersion`, or it states no version while one is asked for | The versions, in words |
| `installable` | Not on this machine; the library lists it (new enough) | An Install button. The owner taps it; the page waits for the install and checks the team again |
| `missing` | Not on this machine and not in the library | The two folders where a private skill would be found |

A position is ready only with `have`. A private skill is never looked for
outside this machine and never uploaded. When the library cannot be reached,
a skill that is not on this machine is reported as `missing`.

A version is read from the skill's `SKILL.md` front matter, then `skill.json`,
and compared number by number (`1.10` is newer than `1.9`).

## Surfaces

- CLI: `crewly workflow list | show <id> | validate <path> | install <path> | fit <id> --team <team> | run <id> --team <team> --input id=value`.
- API: `GET /api/workflows`, `GET /api/workflows/runs` (`?workflowId=`), `GET /api/workflows/runs/:runId`, `GET /api/workflows/:id`, `POST /api/workflows/:id/fit`, `POST /api/workflows/:id/run`.
- Web: Marketplace › Workflows, `/marketplace/workflows/:id`, and one run at `/marketplace/workflows/:id/runs/:runId`.

A run is stored in `~/.crewly/workflow-runs.json` with its request id and
deadline. The request carries the tags `workflow` and `workflow:<id>`.

## Watching a run

The run page is for the owner: it shows how the agents are carrying the run.
It only reads. Nothing is recorded for it beyond what Crewly records anyway:

- the run (`workflow-runs.json`), which keeps the workflow's steps and owner
  gates as they were when it started, so a run stays readable after the file
  changes. A run from before 1.48.38 kept none and is shown with the steps of
  the file as it is now;
- the run's request, which gives the run state: `done`, `cancelled`,
  waiting for the owner (`waiting_confirmation`, `awaiting_followup`), stuck
  (`blocked`), time is up (the time-up message was sent and the request is
  still open), otherwise running;
- the tasks in the task pool that carry the run's request id.

A task belongs to a step when its title starts with the step id in square
brackets (`[write] …`). The brief asks the decomposer to write every task that
way. This is an instruction, like most rules in v1: a task without the mark is
listed under "Tasks that name no step" and is never guessed into a step.

A step's state comes from its tasks: in progress while any is waiting, being
worked on, handed in or sent back; stuck when none moves and one is blocked,
escalated or failed; done when all are done or dropped and at least one is
done. A step with no tasks is "not started", except when a later step has
tasks: then it is counted as done and the page says no task was recorded (the
decomposer's own step usually leaves none).

Not shown: scores, the number of rework rounds per item, and who judged whose
work. They are in the tasks and the request; Crewly does not read them yet.

## Differences from the draft

| Draft | As built | Why |
|---|---|---|
| `steps[].verify`, `verifier.sendBack`, `rework.sendTo` | Removed. The acceptance step is `verifier.step`; rejected work always goes back to its author; `rework.carry` says what goes with it | Each rule is written once, so two fields cannot disagree |
| `stop` described, not kept | `stop.maxMinutes` is required and Crewly acts on it | A run needs one limit that does not depend on an agent remembering it |
| Rules shown as one list | Each rule labelled by who keeps it | Most rules are instructions in v1, and the page should say so |
| Model named per position | Tiers `fast`, `standard`, `strong` | A file stays valid when model names change |
| `content-research` skill in the example | Dropped | That skill does not exist |
| Unknown fields ignored | Unknown fields are errors | A typo must not silently drop a rule |
| A `workflows` field in `plugin.json` | Found by folder | No change to the plugin manifest while the plugin work is open |

## Not in v1

- Crewly checking the score tiers, reviewer independence, rework rounds or
  gates itself. Today these are instructions.
- Stall detection by Crewly (`stallMinutes` is an instruction).
- Checking connectors and tools in the fit check.
- A run page with per-step progress. A run is followed on its request.
- Publishing workflows to the marketplace registry.
- Workflow ids with a plugin prefix.
