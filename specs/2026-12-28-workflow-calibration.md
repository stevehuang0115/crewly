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

## Known limits

- The pack file is readable by the team's agents, so a verifier that opens
  `standard.yaml` can see the known scores. The brief tells it not to; the
  code does not prevent it.
- A run's verdict is not yet refused when its verifier has no passing
  record. That needs the verdict to pass through Crewly (phase 3b, together
  with writing the run's score into a key result).
