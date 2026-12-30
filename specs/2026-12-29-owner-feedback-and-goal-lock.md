# The owner's decisions flow back into the standard; a contract goal is the owner's to change

Date: 2026-12-29. Phase 4 of the workflow / goal design
(phase 1: `specs/2026-12-28-crewly-workflow-standard.md`, phase 2:
`specs/2026-12-28-goal-contract.md`, phase 3: calibration and the Home cards).

## The problem

1. A standard pack says what good is before the work starts. Whether it
   measures what the owner means only shows afterwards, when the owner accepts
   a piece or sends it back. That decision was said in a chat and lost: the
   next run was judged exactly as the last one.
2. The owner could confirm a pack or a goal's key results only from a card.
   There was no place to look at a pack, or at where a goal's key results stand.
3. A goal the owner had turned into a contract could still be rewritten, or
   marked `REACHED`, by any agent through `set-goal`.

## 1. The owner's decisions

`POST /api/workflows/runs/:runId/owner-verdict`
`{ verdict: accepted | rejected, item?, title?, ref?, note?, keep? }`

- Kept with the run (`ownerVerdicts`, with the run's score at that moment). A
  run that is over still takes it.
- When the workflow's standard is a pack, also kept beside the pack in
  `feedback.json` (the last 200), with the pack version the work was judged
  against. The pack itself does not change, so its version, the owner's
  confirmation and the calibration records stay.
- **Who says so.** The owner, from the IDE or with the owner credential. An
  agent may pass the owner's words on (`crewly workflow owner-said <run id>
  --accepted | --rejected --note "<the owner's words>"`): the note is
  required, the entry is marked as passed on, and it never counts as proof.
- **The next run is briefed with it.** The brief gets "What the owner decided
  on earlier work": the newest eight decisions, what the verifier had scored,
  the owner's words. A piece with the fault the owner named does not pass.
- **Drift.** A disagreement is a decision by the owner that contradicts the
  verifier's score: sent back at or above the bar, or accepted below it. Two
  disagreements on the pack version in use mean the pack has drifted: the
  state says so (`feedback.drift`), the IDE shows it, and the brief tells the
  decomposer to tell the owner and have the criteria revised. A changed
  criterion makes the pack a draft, which needs the owner's yes again, and
  the new version starts with no disagreements.
- **A good example more.** With `keep: true` (owner only; needs `title` and
  `ref`) an accepted piece is added to the pack's good examples as
  `owner-<n>`. Criteria and the examples with a known score are untouched, so
  the confirmation holds, and passing calibration records are carried to the
  new version. Not done for `confirm: every-version`, for a link the pack
  already has, or for a decision an agent passed on.

`GET /api/workflows/:id/standard?teamId=` and `GET /api/workflows/teams/:id`
carry the feedback (the second one as counts).

## 2. Looking at them

- `/api/team-goals/:teamId` now says, per result: how it is accepted
  (`accepted { kind, how }`), whether the owner confirmed it, whether it is
  reached, whether it is at target without a measurement anyone stands
  behind, and who measured last. Per goal: `toConfirm` and `reached`.
- `POST /api/team-goals/:teamId/:goalId/confirm` (owner only): the owner's yes
  to every result of the goal that says how it is accepted.
- Through the Cloud relay the owner can read a pack, confirm it, confirm key
  results and record a decision. Saving a pack, asking for research and
  calibrating stay on the machine: those are the agents' part.

The pages themselves are in the web app (the team's Goals and Workflows tabs,
and the run pane).

## 3. A contract goal is read-only for agents

`POST /api/memory/goals` (the `set-goal` skill) answers 409 `goal_locked` when
the caller is not the owner and the project has at least one key result the
owner confirmed. The answer says what to do instead: measure, propose key
results, or ask the owner. The owner still writes the log.

Before any key result is confirmed nothing changes: a team is not held up
waiting for a card.

## Limits, on purpose

- `goals.md` is a file on the owner's machine. An agent with file access can
  still edit it by hand; the lock closes the ordinary path. Under an active
  contract the autopilot decides "reached" from the key results, not from the
  log, so a hand-written `REACHED` ends nothing.
- Who worked on a key result is known to the autopilot (from the tickets), not
  to the team goals view. `reached` there can be true for a value the
  autopilot refuses as measured by its own worker; the autopilot's brief names
  that case.
- A decision is tied to a run. Work made outside a workflow run has no place
  to record one yet.
