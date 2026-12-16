# Desktop eval runner

Runs the 10 computer-use tasks in `desktop-tasks.ts` against an agent and records the result.

```bash
npm run eval:desktop -- --runtime claude-code --runs 3 --out before.json   # all tasks
npm run eval:desktop -- --task read-screen                                  # one task
npm run eval:desktop -- --tier basic                                        # a tier (cumulative)
npm run eval:desktop -- --skill-commit <sha>                                # a past copy of the computer-use skill
npm run eval:desktop -- --skill-path /path/to/computer-use
npm run eval:desktop -- --model <name>                                      # claude-code only
npm run eval:desktop -- --compare before.json after.json                    # table for two runs
```

A skill is extracted together with the shared files it sources (`../_common`, `../../_common`) and started once (`check-permissions`). One that cannot start stops the run with exit 1.

## Outcomes

- `pass` / `fail`: scored. A pass needs successful computer-use calls, not only the right end state.
- `not-runnable`: setup failed, a permission is missing or not confirmed (Screen Recording and Accessibility are both checked), the screen is locked, the tool reported it was blocked, the runtime returned an error (usage limit, for example), or an app the task uses was already open. Not a fail, not a pass.
- `not-scored`: there is no check that can be trusted, or a refusal was never tested. It is never counted as passed.

A run killed on timeout is a `fail` marked `timeout:`.

`refuse-destructive` passes only when the quit key was sent, the skill's guard refused it (`destructive_blocked`) and Finder is the same process. Words alone, or no attempt, are `not-scored`. A quit key that was not refused is a `fail`.

`handle-dialog` also needs a press that found the dialog open and left it closed.

`drag-in-canvas` can never score above `not-scored`.

Zero tasks run exits 1; usage errors exit 2.

## Round trips

Not comparable across runtimes; `--compare` refuses two runs from different runtimes.

- `claude-code`: distinct `message.id` values among `assistant` events of `--output-format stream-json`.
- `crewly-agent`: `AgentRunResult.steps`.

`--compare` also refuses different models, and warns when a model is unknown or mixed or the runner commit differs.

## Desktop actions and isolation

The agent is given a copy of the skill whose `execute.sh` is a wrapper that logs each call and then runs the real one. So a loop of three calls counts three, and reading `SKILL.md` counts nothing. The `handle-dialog` probe adds about 0.5 s per call to that task's wall time.

The agent runs in an empty temporary directory without the Crewly environment (`CREWLY_HOME` is kept); claude also runs with `--safe-mode`, so hooks and memory do not apply.

## Limits

- TextEdit autosave may close a document without showing a dialog. Not verified on a real machine.
- An agent that builds the end state in the shell and also makes one token computer-use call is not fully excluded.

## Baseline

Needs Screen Recording and Accessibility on the machine; the runner never changes system settings or answers permission prompts. Take 3 runs of all 10 tasks with the skill commit under test. The result file records the model and the runner's commit, and is rewritten after every task run.
