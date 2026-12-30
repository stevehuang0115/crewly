# Crewly Workflow, format version 2: the standard

Adds to `specs/2026-12-20-crewly-workflow-v1.md`. Code: `backend/src/services/crewly-workflow/workflow-standard.ts`, `workflow-standard.store.ts`.

## The rule

A workflow has a verifier. A verifier without a stated measure judges by taste, and the authors cannot know what they are aiming at. So a version 2 file must state **what good is, before any work starts**, and the verifier judges against that and nothing else.

Version 1 files still load and run. They get a warning: "this workflow states no standard".

## Two kinds of standard

| | `kind: checks` | `kind: exemplars` |
|---|---|---|
| For | work that can be checked without judgement (code, data, forms) | work that needs judgement (content, video, design) |
| Verifier | `checklist` or `human` | `scored` |
| The standard is | the list in the file; every check says how it is checked | a standard pack kept per team |
| Before a run | nothing to set up | the team's pack must be complete and confirmed by the owner |
| Calibration | none | the verifier scores examples with a known score first |

### `kind: checks`

```yaml
schemaVersion: 2
verifier: { agent: reviewer, step: review, method: checklist, passPolicy: all, cite: true }
standard:
  kind: checks
  checks:
    - id: tests-pass
      says: The tests pass.
      verify: Run the project's test command yourself and paste the last lines of the output into the review notes.
```

`verifier.checks` is not allowed in a version 2 file: the checks are stated once.

### `kind: exemplars`

```yaml
schemaVersion: 2
verifier: { agent: judge, step: judge, method: scored, scale: { min: 0, max: 100 }, tiers: [...], cite: true, independence: { noiseBand: 5 } }
standard:
  kind: exemplars
  sources: [owner, research]     # in the order to try them
  scope: team
  min: { exemplars: 3, anchors: 2 }
  research: { agent: planner, does: Find the best-performing posts of this format in this niche. }
  confirm: first-version         # or every-version
  refreshDays: 90
calibration: { tolerance: 5, maxRounds: 2, onFail: ask-owner }   # onFail: ask-owner | fail
```

## What the validator refuses

- a version 2 file without `standard`
- `kind: checks` with a scored verifier; `kind: exemplars` with a checklist or a person
- a check without `id`, `says` or `verify`; `verifier.checks` in a version 2 file
- `research` among the sources without `standard.research`, an unknown research agent, or the verifier as research agent (the verifier does not pick its own standard)
- `min.exemplars` below 1, `min.anchors` below 2 (one above the bar, one below)
- `calibration.tolerance` more than twice `verifier.independence.noiseBand`; `maxRounds` outside 1 to 10
- `standard`, `calibration` or `verifier.cite` in a version 1 file

## The standard pack

One folder per team and workflow:

- `<project>/.crewly/standards/<team id>/<workflow id>/` when the team works on exactly one project,
- `~/.crewly/standards/<team id>/<workflow id>/` otherwise.

`standard.yaml` in it:

```yaml
schemaVersion: 1
workflowId: content-with-standard
teamId: team-content
version: 3                       # counts up with every save
status: confirmed                # draft | confirmed
criteria:
  - { id: hook, name: Opening hook, weight: 40, full: The first line gives a reason to keep reading., exemplars: [ex-1] }
exemplars:                       # finished pieces everyone agrees are good
  - { id: ex-1, title: Launch thread, ref: https://…, why: Opens with the result. }
anchors:                         # examples with a known score; the verifier is tested against these
  - { id: an-low, title: Weak post, ref: https://…, score: 62, why: No hook. }
source: { by: team-ella, at: 2026-12-28T…, how: Top posts of the niche, last 90 days. }
confirmed: { version: 1, by: a1b2c3d4, at: …, criteria: ['hook:40'], anchors: ['an-low:62'] }
updatedAt: …
```

A pack is complete when it has at least one criterion (each with a weight above 0, what full marks look like, and an example that shows it), the minimum of good examples and of anchors, every anchor score on the verifier's scale, and at least one anchor below the bar and one at or above it.

### Who may do what

- **Anyone on the machine, an agent included, may save a pack.** That is the research.
- **Only the owner confirms it** (`POST /api/workflows/:id/standard/confirm` sits behind the owner gate; an agent's CLI is refused).
- The confirmation records what the owner saw: each criterion with its weight and each anchor with its score. A later save keeps the confirmation when it only adds good examples or anchors. It becomes a draft again when a criterion, a weight, or the score of a confirmed anchor changes, or a confirmed anchor is removed: otherwise the measure could be moved after the owner agreed to it. With `confirm: every-version` every save needs a new yes.
- `status: confirmed` typed into the file by hand does not count without that record.

Limit: the pack is a file on the owner's machine. An agent with file access can rewrite it whole, record included. The gate stops the ordinary path, not a determined one; the same holds for every file-based record in Crewly.

## What Crewly checks, and what the agents follow

Crewly (code):

- `POST /api/workflows/:id/run`, a schedule and the MCP tool all go through `WorkflowRunService.start`, which answers `standard-not-ready` (HTTP 409, with the state and what is missing) when the team's pack is missing, incomplete or not confirmed. Nothing is created.
- The run keeps the pack version it started with (`standardVersion`).

Agents (the brief):

- The pack goes to the authors before they start and to the verifier before it scores.
- Calibration: each member of the verifier position scores the anchors alone; the decomposer compares with the known scores, which the brief does not show and tells it to keep from the verifier. Within `tolerance` on every anchor, and every anchor known to be below the bar also scored below it: calibrated. Otherwise the verifier is told where it was off and tries again, up to `maxRounds`; then the owner is asked (or the run fails, per `onFail`). The result is written to `calibration/` in the pack folder.
- `verifier.cite: true`: every deduction names the criterion or check, and the example it is measured against.

The calibration step is not yet checked by code. That is the next phase, together with a card on Home for the confirmation.

## Routes and commands

| | |
|---|---|
| `GET /api/workflows/:id/standard?teamId=` | where the pack stands: `not-needed`, `in-file`, `missing`, `incomplete`, `draft`, `ready` |
| `PUT /api/workflows/:id/standard` `{ teamId, pack, by? }` | save; answers the state and what is missing |
| `POST /api/workflows/:id/standard/research` `{ teamId }` | sends the workflow's research agent a brief on what to find and how to save it |
| `POST /api/workflows/:id/standard/confirm` `{ teamId }` | the owner's yes |
| `GET /api/workflows/teams/:teamId` | each workflow now carries `standard: { state, canRun, problems }` |

```
crewly workflow standard <id> --team <teamId>                 # show
crewly workflow standard <id> --team <teamId> --set pack.yaml  # save
crewly workflow standard <id> --team <teamId> --research       # ask the research agent
crewly workflow standard <id> --team <teamId> --confirm        # the owner's yes
```

## Not in this change

- Code that checks the calibration record before the verifier's scores count.
- A Home card for confirming a pack; a page that shows it.
- The owner's accept and reject decisions flowing back into the pack.
- Goals and key results that are accepted by a workflow's verifier.
