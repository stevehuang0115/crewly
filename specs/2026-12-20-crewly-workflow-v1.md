# Crewly Workflow v1: the format as built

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

The built-in example is `config/workflows/content-production/workflow.yaml`.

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
- each needed skill is usable (see "Skills: named, never contained");
- the runtime, when the position names one.

Model tier, connectors and tools are shown as notes and do not block a run.
The check reads only. It installs nothing and adds nobody.

## Skills: named, never contained

A workflow names the skills it needs by id. It never contains a skill folder:
a skill has one home, so there is one copy to update and no second copy to
drift. This is the rule the plugin spec already follows
(`specs/2026-12-19-crewly-plugin.md`).

The fit check looks for each skill in this order and reports one state:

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
- API: `GET /api/workflows`, `GET /api/workflows/runs`, `GET /api/workflows/:id`, `POST /api/workflows/:id/fit`, `POST /api/workflows/:id/run`.
- Web: Marketplace › Workflows, and `/marketplace/workflows/:id`.

A run is stored in `~/.crewly/workflow-runs.json` with its request id and
deadline. The request carries the tags `workflow` and `workflow:<id>`.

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
- Packing a private workflow with its skills into one file for another
  machine (`export` / `import`).
- Workflow ids with a plugin prefix.
