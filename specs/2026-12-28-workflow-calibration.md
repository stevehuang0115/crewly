# Workflow standard, phase 3a: calibration Crewly checks, and the owner's card

Date: 2026-12-28. Follows `specs/2026-12-28-workflow-standard.md`.

## What was missing

- Calibration was a paragraph in the lead's brief. The lead compared the
  verifier's scores with the known ones and wrote a file. Nothing checked it,
  and the lead had to see the known scores to compare.
- A complete pack waited for `crewly workflow standard … --confirm` in a
  terminal. An owner who lives in Slack or the IDE never saw it.

## Calibration

`POST /api/workflows/:id/standard/calibrate` `{ teamId, scores: { <anchor id>: <score> } }`
(CLI: `crewly workflow standard <id> --team <t> --calibrate '<json>'`).

- Refused (409 `not-confirmed`) until the pack is confirmed.
- Every anchor must be scored, and nothing else (400 `bad-scores`; such a
  call is not a try).
- Passed when every score is within the workflow's tolerance of the known
  score, and no example known to be below the accept bar was scored at or
  above it.
- The answer names the missed examples and the direction (too high / too
  low), never the known score.
- Tries are counted per verifier and pack version, up to
  `calibration.maxRounds`; after that 409 `out-of-tries`, with what the
  workflow says to do (ask the owner, or fail the run).
- A passing record is kept in `calibration.json` beside the pack; a verifier
  with one is not asked again until the pack changes.
- Who scored is the caller's identity when the request carries one, else the
  session name the command line gives.
- `GET …/standard` also answers `calibration: { packVersion, calibrated: [{by, at}] }`.

The brief now tells the verifier to hand its scores to Crewly, and the lead
to count only verdicts from a calibrated verifier.

## The owner's card

When a save leaves a pack complete and unconfirmed, the owner gets one card
(kind `workflow_standard`): what the work is judged on, how many examples,
who put it together. "Confirm" confirms that version; "Not yet" (also the
default after 7 days) changes nothing. A newer save withdraws the older
card. A card about a version the pack no longer has confirms nothing. The
CLI confirmation still works.

## Verdicts go through Crewly, and into key results

`POST /api/workflows/runs/:runId/verdict` `{ score, item?, note? }`
(CLI: `crewly workflow verdict <run id> --score <n> [--item <piece>] [--note <text>]`).

- The verdict is kept with the run (`verdicts`). The run's score is, per
  piece of work, the mean of each verifier's latest verdict, then the mean
  over the pieces.
- For a workflow with a standard pack, a verdict from a verifier without a
  passing calibration record on the pack as it is now is refused
  (409 `not-calibrated`).
- The score must be inside the verifier's scale; a closed run takes no more
  verdicts.
- The run's score is written into the key results of the team's projects
  that are accepted by this workflow (`verify.kind: workflow`, same
  `workflowId`), with the verifier as the one who measured:
  - with `minScore`: the key result counts runs. A run that scored at least
    that adds one, once per run;
  - without: the key result's value is the latest run's score.
- The brief of a scored workflow tells the team that a score which only
  appears in a message is not on record.

## Known limits

- The pack file is readable by the team's agents, so a verifier that opens
  `standard.yaml` can see the known scores. The brief tells it not to; the
  code does not prevent it.
- Who judged is the caller's identity when the request carries one; from the
  command line it is the session name the agent's shell gives, which an agent
  could set to something else.
- Crewly does not check that a run's work was accepted by the lead only
  after a verdict is on record; the rework loop still runs on the lead's
  reading of the scores.
