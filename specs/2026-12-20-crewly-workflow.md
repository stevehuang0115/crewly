# Crewly Workflow: format and MVP spec (2026-12-20)

Status: draft for review by Sam, then Steve. No code starts before both approve.
Author: Max. Related: `specs/2026-12-19-crewly-plugin.md` (a Plugin can carry workflows).

## 0. Summary

- A **Crewly Workflow** is one file that says how several agents work together on one kind of job: which agents (roles), what each needs (capabilities), the steps and hand-offs, who breaks the work down (decomposer), who accepts it (verifier) with a pass bar, when work goes back for rework, and when to stop.
- Terms (agreed with Steve): **Skill** = one thing one agent does. **Workflow** = how several agents work together. **Plugin** = the install package; it can carry workflows.
- Format: **one YAML file per workflow**, `workflow.yaml`, plus an optional `README.md`. Reasons in section 2.
- Industry check (section 1): no product we checked declares roles, capabilities, decomposer and verifier with a pass bar and a send-back rule in one declarative file. That combination is our own. We copy small, proven pieces (CrewAI's retry cap on a failed check, Microsoft Magentic's stall and round limits, Claude Code's Markdown-plus-frontmatter agent files).
- MVP (1-2 days): types + validator, loader, read-only API, `crewly workflow validate|list|show`, and a "run" that turns a workflow into a brief for the decomposer role through the existing delegate path. No new scheduler or runner engine. Section 8.
- The content team is written out in full in section 9. It uses the Content Judge v1.1 skill as the verifier.

## 1. Industry check (official docs opened on 2026-12-20)

Question from Steve: are industry workflows written like this (agents, capabilities, collaboration, who decomposes, who accepts)?

Answer: **partly. No product has all four in one declarative file.**

| Product | How it is written | Roles | Capabilities per agent | Decomposer | Verifier, pass bar, send-back | Stop limits |
|---|---|---|---|---|---|---|
| CrewAI Crews ([crews](https://docs.crewai.com/en/concepts/crews), [agents](https://docs.crewai.com/en/concepts/agents), [tasks](https://docs.crewai.com/en/concepts/tasks)) | Config (JSONC or YAML) or Python | Yes: `role`, goal, backstory | Yes: `tools`, `llm` per agent | Opt-in: `process: hierarchical` gives a manager that delegates and validates | Partial: a task `guardrail` (function or plain-language string); on failure the error goes back to the agent and the task is retried up to `guardrail_max_retries` (default 3) | `max_iter` (20), `max_execution_time`, `max_retry_limit` |
| CrewAI Flows ([flows](https://docs.crewai.com/en/concepts/flows)) | Python only (`@start`, `@listen`, `@router`) | No | No | No | No automatic rework loop | Developer code |
| LangGraph ([workflows and agents](https://docs.langchain.com/oss/python/langgraph/workflows-agents), [multi-agent](https://docs.langchain.com/oss/python/langchain/multi-agent)) | Python/JS code (`StateGraph`) | No role field | Tools bound in code | Pattern "orchestrator-worker" written by the developer | Pattern "evaluator-optimizer" written by the developer ("continues until an acceptable response is generated") | None in the examples |
| OpenAI Agents SDK ([handoffs](https://openai.github.io/openai-agents-python/handoffs/), [multi-agent](https://openai.github.io/openai-agents-python/multi_agent/), [guardrails](https://openai.github.io/openai-agents-python/guardrails/)) | Python/TS code | `name` + handoff description, no role field | `instructions`, `tools`, `handoffs` per agent | Manager via `Agent.as_tool()` or a triage agent, in code | Guardrails halt the run; they do not send work back. Evaluator loop is developer code | `max_turns` |
| Microsoft Agent Framework / AutoGen ([overview](https://learn.microsoft.com/en-us/agent-framework/overview/), [workflows](https://learn.microsoft.com/en-us/agent-framework/workflows/), [orchestrations](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/), [magentic](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/magentic); AutoGen [stable](https://microsoft.github.io/autogen/stable/) is archived and points to Agent Framework) | Code (C#/Python); declarative workflows are listed as a feature, format page not checked | name, description, instructions | tools, model per agent | Yes in Magentic: a manager plans and keeps a progress ledger | Magentic checks "is the request satisfied" and replans; Sequential cannot return to a previous agent; AutoGen critic ends on the word "APPROVE" | Magentic `max_round_count=10`, `max_stall_count=3`, `max_reset_count=2`; AutoGen `max_messages` |
| Claude Code ([workflows](https://code.claude.com/docs/en/workflows), [sub-agents](https://code.claude.com/docs/en/sub-agents), [skills](https://code.claude.com/docs/en/skills)) | Agents are Markdown files with YAML frontmatter; the workflow itself is a JavaScript script | Per-agent `name` and `description` | `tools`, `model`, `skills`, `mcpServers`, `maxTurns` in the frontmatter | "Claude is the orchestrator"; the script fans out subagents | Left to the prompt ("agents review each other's findings"); no pass bar field | `maxTurns` per agent |
| n8n ([AI overview](https://docs.n8n.io/advanced-ai/), evaluations) | Visual canvas; one Agent node with tools attached | Not declared | Tools attached to the node | Not declared | Evaluations with metrics measure quality; not a send-back step | Not checked |

Notes on how sure we are: the first five rows were read from the pages linked; for CrewAI Flows and some Claude Code sub-pages only part of the page was read, and the n8n workflow JSON and Agent-node pages were not opened, so we make no claim about n8n's file format or limits.

What the table says:

1. **Declarative agent files with roles and tools are common** (CrewAI, Claude Code). We copy that: one block per agent with role and needs.
2. **A manager that breaks work down exists** (CrewAI hierarchical, Magentic), but it is a mode, not a named field next to the verifier.
3. **A real acceptance step with a score, a pass bar and a send-back rule is not declared anywhere.** The closest are CrewAI's guardrail retries and the evaluator-optimizer pattern, both written by the developer for one task. This is **Crewly's own part**: a named verifier, a scoring bar with tiers (Steve's 80 / 90 for content), who sends work back, how many rounds, and when to hand to the human.
4. **Stop limits exist** in CrewAI and Magentic (rounds, stalls, time). We copy the idea: every workflow must declare rework rounds and a stall rule; a workflow without a stop rule fails validation.

## 2. File format

### 2.1 Decision: one YAML file, `workflow.yaml`

Why YAML and not Markdown + frontmatter:

- A workflow is mostly structure (lists of agents, steps, bars), which YAML holds without prose. Markdown + frontmatter fits a one-agent file (Claude Code sub-agents); a workflow is many agents in one file.
- Crewly already reads YAML/JSON for team templates (`config/templates/*.json`, `TeamTemplate` in `backend/src/types/team-template.types.ts`) and plugin manifests (`plugin.json`). A validator in the same style is the smallest change.
- Prose still has a place: free text fields (`brief`, `instructions`) hold it, and a `README.md` next to the file explains the workflow to people.

Why not JSON: comments matter when a person edits a scoring bar, and JSON has none.

Why not code (LangGraph, OpenAI): it cannot be listed, validated, shown on a phone or shared without running it.

### 2.2 Top level

```yaml
schemaVersion: 1
id: content-production          # slug, unique, ^[a-z0-9-]+$
name: Content production with a judge
description: One line a person reads in the list.
version: 1.0.0
author: Crewly
category: content               # same set as TeamTemplate categories
tags: [content, judge]
crewly: { minVersion: 1.49.0 }
inputs:  [...]                  # 2.3
agents:  [...]                  # 2.4
steps:   [...]                  # 2.5
decomposer: planner             # an agent id: who breaks the job down
verifier:   {...}               # 2.6: who accepts, the bar, send-back
rework:     {...}               # 2.7
stop:       {...}               # 2.8
outputs: [...]                  # what the run hands back
humanGates: [...]               # steps that wait for a person (2.9)
```

### 2.3 `inputs` and `outputs`

```yaml
inputs:
  - { id: topic, label: Topic card, type: text, required: true }
  - { id: platform, label: Platform, type: choice, options: [xhs-image-post, x-short-post, short-video-script], required: true }
outputs:
  - { id: draft, label: Approved draft, kind: file }
  - { id: scorecard, label: Judge scorecard, kind: file }
```

Types: `text`, `choice`, `file`, `url`. `kind`: `file`, `url`, `pr`, `text`.

### 2.4 `agents`: which agents, what each needs (Steve points 1 and 2)

One entry per role in the workflow. A role is a position, not a person: a team maps its members onto roles at install.

```yaml
agents:
  - id: planner                   # referenced by steps, decomposer, verifier
    role: team-leader             # maps to TemplateRole.role in a team
    description: Breaks a topic into assignments and keeps the run moving.
    canDelegate: true             # maps to TemplateRole.canDelegate
    needs:                        # capabilities
      skills: [get-sops, delegate-task]
      tools: []                   # CLI tools the agent must have (same shape as requires.tools in plugin.json)
      connectors: []              # e.g. google-drive, slack
      model: { tier: standard }   # fast | standard | strong
      runtime: any                # any | claude-code | gemini-cli | codex-cli | crewly-agent ...
    count: 1
  - id: writer
    role: content-strategist
    needs: { skills: [content-writing], model: { tier: standard } }
    count: 2
```

Rules:

- `id` is unique in the file. `role` is a free string that should match a role under `config/roles/` (for example `content-strategist`); the validator warns, not fails, on an unknown role, because Plugins can add roles.
- `needs.skills` are skill ids from the registry. The validator checks they exist and, when the workflow is in a Plugin, that they are listed in the plugin's `skills[]`.
- `needs.model.tier` is a tier, never a model name, so the workflow does not rot when models change. The team's runtime settings map tiers to models.
- `needs` is a requirement, not an assignment. At install, Crewly compares each agent's needs against the matched team member (skills assigned, runtime, connectors) and shows what is missing (section 6).

### 2.5 `steps`: how agents collaborate (Steve point 3)

A step is one unit of work by one agent (or one agent per item for `forEach`), with an explicit hand-off.

```yaml
steps:
  - id: plan
    agent: planner
    does: Split the topic card into one assignment per platform and format.
    produces: [assignments]
    next: [write]
  - id: write
    agent: writer
    forEach: assignments          # one run of this step per assignment
    does: Write the draft for the assignment's platform and format.
    consumes: [assignments]
    produces: [draft]
    next: [judge]
  - id: judge
    agent: judge
    verify: true                  # this step is the acceptance step (2.6)
    consumes: [draft]
    produces: [scorecard]
```

Fields: `id`, `agent`, `does` (instruction to the agent), `consumes` / `produces` (names of artifacts; the validator checks every consumed name is produced by an earlier step or an input), `next` (list of step ids; the graph must have no cycle outside the declared rework loop), `forEach` (optional), `parallel` (optional, steps that may run together), `timeout` (optional, minutes).

Order is the order of `next`. There is no expression language in the MVP: no conditions, no loops except rework.

### 2.6 `verifier`: who accepts, the bar, who sends back (Steve point 4)

```yaml
decomposer: planner
verifier:
  agent: judge                     # who accepts
  step: judge                      # the step that produces the verdict
  method: scored                   # scored | checklist | human
  skill: content-judge             # the skill that scores
  scale: { min: 0, max: 100 }
  tiers:                           # the pass bar
    - { id: keep-revising, below: 80,  action: rework }
    - { id: to-owner,      from: 80, below: 90, action: accept, then: human-gate }
    - { id: strong,        from: 90,   action: accept, then: human-gate, flag: top }
  independence:
    notAuthor: true                # the verifier is never the author of the draft
    reviewers: 2                   # independent scorers; the result is their mean
    noiseBand: 5                   # a spread up to this is noise
  sendBack: { to: author, with: topFixes }   # who gets the work back and what goes with it
```

- `decomposer` and `verifier.agent` are required and must be different agents (a workflow where the same agent plans and accepts is refused; this is the check Crewly's team norms already apply to workers).
- `method: scored` needs `scale` and `tiers`; `checklist` needs `checks: [...]` (each pass/fail, `passPolicy: all|majority|critical_only` as in the existing `VerificationPipeline`); `human` makes the owner the verifier.
- `action` is `accept` or `rework`. `then: human-gate` means accepting does not publish: it goes to a person (section 2.9).
- `skill` is the thing that does the scoring. The workflow holds the bar; the skill holds the rubric. For content, the bar (80 and 90) lives in the workflow, and the rubric stays in `content-judge`.

### 2.7 `rework`: when work goes back

```yaml
rework:
  maxRounds: 4                 # send-backs per item before escalating
  sendTo: author               # the agent that produced the rejected artifact
  carry: [scorecard, topFixes] # what the author receives
  onExhausted: escalate        # escalate | accept-best | fail
  escalateTo: planner
```

A verdict with `action: rework` returns the item to the step that produced it, with `carry`. After `maxRounds` the `onExhausted` rule applies. `maxRounds` is required.

### 2.8 `stop`

```yaml
stop:
  maxMinutes: 240              # whole run
  stallMinutes: 30             # no step finished in this time
  onStall: ask-planner         # ask-planner | escalate | fail
  onFail: report-owner
```

Required: `maxMinutes` and at least one of `stall*` or `rework.maxRounds`. Missing stop rules fail validation (from the industry check, point 4).

### 2.9 `humanGates`

```yaml
humanGates:
  - id: owner-approval
    after: judge
    who: owner
    note: Nothing publishes without the owner's explicit yes.
```

A gate stops the run until a person answers. Crewly agents never publish on their own authority; the existing rule (agents draft, a person approves) becomes a declared field.

### 2.10 Validation (fails the install)

- ids unique; `decomposer` and `verifier.agent` exist and differ.
- every step's agent exists; every consumed artifact is produced earlier; no cycle except rework.
- exactly one `verify: true` step, and it is `verifier.step`.
- scored tiers cover the whole scale with no gap or overlap.
- `rework.maxRounds`, `stop.maxMinutes` present.
- every `needs.skills` id exists in the registry.
- Report in the output what was examined (agents, steps, skills, tiers), and refuse success on zero (team norm: a guard reports what it examined).

## 3. How it maps onto Crewly today

| Workflow part | Existing Crewly piece | Mapping |
|---|---|---|
| `agents[].role`, `canDelegate`, `count` | `TemplateRole` in `team-template.types.ts`, `~/.crewly/teams/<id>/` members | Installing a workflow onto a team maps each workflow agent to a member by role; `canDelegate` must already hold |
| `needs.skills` | skills registry, `config/skills/registry.json`, role `defaultSkills` | Checked against the member's assigned skills; missing ones are listed, never installed silently |
| `needs.model.tier`, `runtime` | team runtime settings, `runtimeOverride` | Compared with the member's runtime |
| `decomposer` | the delegating lead (`delegate-task`, `create-request`) | The run is handed to the decomposer as one request with the workflow brief |
| `steps` | WorkItems under one Request (`delegate-task` per assignment) | One WorkItem per `forEach` item; `next` decides who gets it |
| `verifier`, `tiers` | `VerificationPipeline` (`passPolicy`, `maxRetries`), verify items, `config/quality-gates/` | `checklist` reuses `VerificationPipeline`; `scored` adds the scale and tiers; `rework.maxRounds` maps to `maxRetries` |
| `rework.sendTo` | the existing "rejected, retry n/3" WorkItem path | Reuses the retry mechanism and its feedback text |
| `humanGates` | owner decision cards (`ask-owner`) and `content-approvals` | Gate creates a decision card |
| `stop` | WorkItem lease and stall handling, task-pool | Used as limits on the Request |

No new execution engine is needed: a workflow is a typed, validated description that the decomposer receives and that Crewly's existing delegate, verify and retry pieces carry out.

## 4. Fit inside a Plugin

```
config/plugins/<plugin-id>/
  plugin.json            # lists skills[] and, new, workflows[]
  workflows/
    <workflow-id>/
      workflow.yaml
      README.md
```

`plugin.json` gets one optional field:

```json
"workflows": [{ "id": "content-production", "path": "workflows/content-production/workflow.yaml" }]
```

- A Plugin may carry zero or more workflows; a workflow also works alone under `config/workflows/<id>/` (core workflows) or `~/.crewly/workflows/<id>/` (user-made).
- Install order inside a Plugin: skills first (as today), then workflows, so the validator can check `needs.skills`.
- `permissions` of the Plugin must cover the union of the workflow's `needs.connectors` and `tools`; a mismatch fails the plugin validator.
- Uninstalling a Plugin removes its workflows and leaves the skills rule from the Plugin spec (section 4.3 there) untouched.

## 5. How a person sees, installs and runs it

- **See:** a Workflows list (and a detail page) in the dashboard Marketplace area: name, one-line description, the agents (role chips with what each needs), a flow of steps with the decomposer and the verifier marked, the pass bar in plain words ("80 and up goes to you; below 80 goes back to the writer, up to 4 times"). Phone first.
- **Install:** `crewly workflow install <id>` or the dashboard Install button. It shows "fits your team" (each agent matched to a member, with missing skills or connectors) before it does anything.
- **Run:** pick a team, fill in `inputs`, press Run. Crewly creates one Request, hands the workflow brief to the decomposer, and from there the run is ordinary Requests and WorkItems that the owner already sees. The run page shows the step graph with state per step and the verdicts.
- **Share:** a workflow folder, or a Plugin that contains it, is the unit that is shared.

## 6. Matching a team to a workflow ("fits your team")

For each workflow agent, find members with the same `role`; count must be met; then list gaps:

- missing skills (not installed or not assigned to the member),
- runtime mismatch,
- missing connector,
- no member for a role.

Result per agent: `ready`, `needs: [...]`, or `no member`. The run button is enabled when all are `ready`. Crewly never assigns skills or hires members without a click.

## 7. Out of scope for the MVP

Conditions and expressions in steps; visual editor; cross-team workflows; automatic team creation from a workflow; a rubric editor; publishing to the Cloud marketplace; per-workflow billing; running a workflow without a human-readable decomposer.

## 8. MVP scope (1-2 days, one developer)

**Day 1: format and engine pieces**

- `backend/src/types/workflow.types.ts` (+ test): `WorkflowDefinition` and sub-types; type guards.
- `backend/src/services/workflow/workflow-validator.ts` (+ test): all checks in 2.10, returning a report with counts examined.
- `backend/src/services/workflow/workflow-loader.service.ts` (+ test): read YAML from `config/workflows/`, `~/.crewly/workflows/` and installed plugins.
- `backend/src/services/workflow/workflow-fit.service.ts` (+ test): the team match in section 6.
- `backend/src/services/workflow/workflow-brief.ts` (+ test): render a workflow plus inputs into the decomposer's brief (steps, bar, rework, stop, human gates).
- `config/workflows/content-production/{workflow.yaml,README.md}`: the example in section 9.
- A YAML parser dependency check (reuse the one already in `backend/package.json`; none added if present).

**Day 2: surface**

- `backend/src/controllers/workflow/workflow.controller.ts` (+ test) and routes: `GET /api/workflows`, `GET /api/workflows/:id` (with validation report), `POST /api/workflows/:id/fit` (body `{teamId}`), `POST /api/workflows/:id/run` (body `{teamId, inputs}`; creates one Request for the decomposer using the existing request path).
- `cli/src/commands/workflow.ts` (+ test): `crewly workflow list | show <id> | validate <path> | run <id> --team <id>`.
- `plugin.json` `workflows[]` field in `backend/src/services/plugin` validator and `docs` (small; follows plugin task T1).
- `frontend/src/pages/Workflows.tsx` and `WorkflowDetail.tsx` (+ tests): read-only list and detail, "fits your team", Run dialog; row in `frontend/FEATURE_MAP.md` (the feature-map test requires it); phone and desktop pictures for the hand-in.

**Not in the MVP:** step-by-step run state graph beyond the existing Request/WorkItem pages (the run page links to them). Rework and verify use the existing WorkItem retry path; the brief tells the verifier the bar, and a later slice makes the bar machine-enforced (scored verdict stored on the WorkItem).

**Open points for Sam/Steve before code**

1. The bar is enforced by the brief and by the verifier skill in the MVP, not by a Crewly check on the score. Enforce the number in a second slice?
2. Two independent scorers: the format states it; the MVP does not schedule them, the decomposer does.
3. Where installed workflows live for a team: `~/.crewly/workflows/` (global) in the MVP.

## 9. Full example: the content team

Sources read (Marketing team, Content Judge, repo SOP):

- `ops/marketing/skills/content-judge/SKILL.md` v1.1 (2026-12-16): inputs `draft, platform, format, author`; 5-part output; two independent scorers, never the author; mean; noise band 5; 100-point scale; below 80 keeps revising and is not sent to the owner, 80-89 goes to Steve, 90+ is the strongest recommendation; "a score never means publish"; weekly self-update only if the holdout ranking improves.
- `~/.crewly/teams/03bf7d62-.../norms/roles-and-delegation.md`: Ella leads and is the only one who delegates; Luna, Lyra, Dana are content-strategists.
- `.../norms/crewlyai-content-ops.md`: workers open draft PRs and never merge; Ella reviews, builds and merges; Steve approves previews.
- `.../norms/self-media-method-2026-12.md`: weekly decision list, 48 hour default, nothing publishes without Steve's yes.
- `.../sops/content/topic-to-flopost-intake.md`: topic cards, Steve is the only approver.
- `config/domain-sops/content-production-pipeline.sop.md`: five phases, escalation after three rejections.
- The Content Judge reviewer rule: non-Luna drafts are scored by Luna and one of Dana or Lyra; Luna's drafts by Dana and Lyra.

```yaml
schemaVersion: 1
id: content-production
name: Content production with a judge
description: Turn a topic card into a draft that a judge scores; below 80 goes back to the writer, 80 and up goes to the owner.
version: 1.0.0
author: Crewly
category: content
tags: [content, judge, self-media]
crewly: { minVersion: 1.49.0 }

inputs:
  - { id: topic, label: Topic card, type: text, required: true }
  - { id: platform, label: Platform and format, type: choice, required: true,
      options: [xhs-image-post, x-short-post, x-linkedin-long-post, short-video-script] }
outputs:
  - { id: draft, label: Draft that passed the bar, kind: file }
  - { id: scorecard, label: Judge scorecard, kind: file }

agents:
  - id: planner
    role: team-leader
    description: Splits the topic card into assignments and carries the run (Ella's role).
    canDelegate: true
    needs: { skills: [delegate-task, get-sops], model: { tier: standard } }
    count: 1
  - id: writer
    role: content-strategist
    description: Writes the draft for one platform and format (Lyra, Dana, or Luna).
    needs:
      skills: [content-research]
      model: { tier: standard }
    count: 2
  - id: judge
    role: content-strategist
    description: Scores the draft with Content Judge; two independent scorers, never the author (Luna plus Dana or Lyra).
    needs:
      skills: [content-judge]
      model: { tier: strong }
    count: 2

decomposer: planner

steps:
  - id: plan
    agent: planner
    does: Read the topic card, pick the platform and format rubric, write one assignment per draft with the facts and sources the writer must use.
    produces: [assignments]
    next: [write]
  - id: write
    agent: writer
    forEach: assignments
    does: Write the draft in Steve's voice for the assignment's platform and format. Do not publish.
    consumes: [assignments]
    produces: [draft]
    next: [judge]
  - id: judge
    agent: judge
    verify: true
    does: Score the draft against the matching rubric, each scorer on their own, then take the mean. List the deductions and the 1-3 fixes that gain the most points.
    consumes: [draft]
    produces: [scorecard, topFixes]

verifier:
  agent: judge
  step: judge
  method: scored
  skill: content-judge
  scale: { min: 0, max: 100 }
  tiers:
    - { id: keep-revising, below: 80, action: rework }
    - { id: to-owner, from: 80, below: 90, action: accept, then: human-gate }
    - { id: strong, from: 90, action: accept, then: human-gate, flag: top }
  independence: { notAuthor: true, reviewers: 2, noiseBand: 5 }
  sendBack: { to: author, with: topFixes }

rework:
  maxRounds: 4
  sendTo: author
  carry: [scorecard, topFixes]
  onExhausted: escalate
  escalateTo: planner

stop:
  maxMinutes: 240
  stallMinutes: 30
  onStall: ask-planner
  onFail: report-owner

humanGates:
  - id: owner-approval
    after: judge
    who: owner
    note: A score is not permission to publish. Nothing goes out without the owner's explicit yes.
```

What matches today, what is a choice:

- Matches: roles (Ella leads and delegates; Luna, Lyra, Dana write and score), the 100-point scale, 80/90 tiers, the rule that the author never scores, two independent scorers with a mean and a 5-point noise band, below 80 goes back and is not sent to Steve, and no publishing without Steve's yes.
- Our choice, not from a file: `maxRounds: 4` and the 240/30 minute limits (the repo SOP escalates after 3 rejections; the judge has no cap today). Sam or Ella should set the numbers.
- The `content-research` skill id is a placeholder; the writers today work from the weekly study and the method library, not one named skill. The MVP check lists it as a missing skill until the real id is chosen.
- Weekly self-update of the rubric stays in the `content-judge` skill, not in the workflow.

## 10. Risks

- A format nobody uses: mitigated by one real workflow (content) from day 1 and by reading the same file in the brief the lead already gets.
- Bar not enforced by code in the MVP: stated in section 8.
- `role` names differ between teams: the fit check shows it; no silent mapping.
