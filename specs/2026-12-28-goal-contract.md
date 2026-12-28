# Goal contract: a goal is reached when its confirmed key results are

Date: 2026-12-28. Phase 2 of the workflow / goal design
(phase 1: `specs/2026-12-28-crewly-workflow-standard.md`).

## The problem

The ticket autopilot plans toward a goal that is free text. A replan ticket
has to name "a metric", but any five characters pass. Nobody measures
anything, and a goal is only ever done when someone writes `REACHED` by hand.
So the autopilot loops, but it cannot tell whether the loop is getting closer.

## What changes

A goal becomes a **contract**: key results, each with a baseline, a target
and how it is accepted, confirmed by the owner. From then on code reads the
contract; an agent saying "done" changes nothing.

| State | Meaning | What the autopilot does |
|---|---|---|
| `none` | The project has no goal in the OKR store (it may still have one in `goals.md`) | Replans as before, and asks the driver to propose key results first |
| `needs-key-results` | A goal, no key result | same |
| `needs-verification` | Key results, none confirmed, one does not say how it is accepted | same, listing the drafts |
| `needs-confirmation` | Drafts are complete; the owner has not confirmed | same, and says they are waiting |
| `active` | A confirmed key result is not reached | Brief lists the key results and points at the one furthest behind; a replan ticket must name a confirmed key result |
| `reached` | Every confirmed key result is reached | No replan. The owner is told once. The owner closes the goal |

A team is never left idle waiting for a card: until key results are
confirmed, replans still open tickets under the old rule (name a metric).

### A key result

`KeyResult` (the existing OKR store) gains two fields:

- `verification { kind: metric | check | workflow, how, workflowId?, minScore? }`:
  who or what says it is reached. `metric` is a number read from somewhere,
  `check` is something run or opened, `workflow` is the verifier of a Crewly
  Workflow.
- `confirmed { by, at, target, how }`: the owner's yes, with what they saw.
  Changing the target or the acceptance afterwards voids it.

### Reached

A confirmed key result is reached when all of these hold:

1. its value is at or past the target;
2. the latest measurement is exactly that value (a value written straight
   onto the key result has nobody behind it);
3. the backend knows who measured: `KRMeasurement.by` is set from the
   caller's identity (the owner, or the agent's session), never from the body;
4. that caller did not work on it: they are not the assignee of a ticket
   whose metric line names the key result.

Otherwise the brief says which rule failed (`measured by someone who worked
on it`, `nobody measured it`) and planning goes on.

### Proposing and confirming

`POST /api/project-ticket-autopilot/:project/key-results` (owner,
orchestrator or a lead of the project), skill
`project-tickets key-results --project P --json '{…}'`:

- one to six key results, each `title, baseline, target, unit, verify {kind, how}`;
  everything wrong is named in one answer;
- saved on the project's active goal (created with `objective` when the
  project has none), unconfirmed. Confirmed key results stay; earlier drafts
  are replaced;
- the owner gets one card (decision kind `goal_key_results`): **Confirm** or
  **Not these**. Only an explicit Confirm confirms. A card that runs out of
  time (7 days) confirms nothing, and the proposer gets a notice to ask what
  should change;
- when the owner proposes them, that is the confirmation.

`GET` on the same path returns where the contract stands.

### Nothing moving

Each goal replan under an active contract records the confirmed values. When
`CONTRACT_STALE_REPLANS` (2) more replans go by with the same values, the
owner is told once that no key result has moved.

## Files

- `types/v2/key-result.types.ts`: `KRVerification`, `KRConfirmation`,
  `readKRVerification`, `isKRConfirmed`, `KRMeasurement.by`
- `services/v3/kr-tracking.service.ts`: `confirmForMission`, verification on
  update, `by` on a measurement
- `controllers/mission/kr.controller.ts`: sets `by` from the caller
- `services/project-tickets/ticket-autopilot-contract.ts`: the contract (pure)
- `services/project-tickets/goal-contract.store.ts`: reading, proposing,
  confirming
- `services/project-tickets/ticket-autopilot.service.ts`: `contract` deps,
  replan brief, ticket rule, goal reached, nothing moving,
  `proposeKeyResults`, `contractOf`, `onContractDecision`
- `config/skills/agent/core/project-tickets`: `key-results`

## Limits, on purpose

- A worker is recognised by a ticket's assignee matching the caller's
  session. A ticket that names no key result ties nobody to it.
- `workflow` acceptance is stated and shown, but a run's score is not read
  yet: someone records it with `measure-kr`. Phase 3 links runs to key results.
- `goals.md` still works as the goal text. It is not turned into key results.
- Nothing closes a goal automatically.
