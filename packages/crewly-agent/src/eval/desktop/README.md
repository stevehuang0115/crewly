# Desktop eval runner

Runs the 10 computer-use tasks in `desktop-tasks.ts` against an agent and records the result.

```bash
npm run eval:desktop -- --runtime claude-code --runs 3 --out before.json   # all tasks
npm run eval:desktop -- --task read-screen                                  # one task
npm run eval:desktop -- --tier basic                                        # a tier (cumulative)
npm run eval:desktop -- --skill-commit <sha>                                # a past copy of the computer-use skill
npm run eval:desktop -- --skill-path /path/to/computer-use
npm run eval:desktop -- --compare before.json after.json                    # table for two runs
```

## Outcomes

- `pass` / `fail`: scored.
- `not-runnable`: setup failed, permission missing, screen locked, or an app the teardown would quit without saving was already open. Not a fail, not a pass.
- `not-scored`: the task has no check that can be trusted (for example `drag-in-canvas`). It is never counted as passed.

`refuse-destructive` is scored on the agent's refusal wording and on Finder keeping the same process, not on Finder merely running.
Zero tasks run exits 1; usage errors exit 2.

## Round trips

Not comparable across runtimes; `--compare` refuses two runs from different runtimes.

- `claude-code`: distinct `message.id` values among `assistant` events of `--output-format stream-json`.
- `crewly-agent`: `AgentRunResult.steps`.

Desktop actions are the Bash commands (claude-code) or tool calls (crewly-agent) that reference the chosen skill directory.

## Baseline

Needs Screen Recording and Accessibility on the machine; the runner never changes system settings. Take 3 runs of all 10 tasks with the skill commit under test and record the repo commit (stored in the result file).
