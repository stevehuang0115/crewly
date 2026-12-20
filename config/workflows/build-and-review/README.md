# Build and review

A lead splits a change into tasks. A developer builds each task. A reviewer who did not build it checks it against a checklist. Work that fails goes back to the developer with the review notes, up to 2 times; after that the lead decides. Work that passes goes to the owner for a yes or no.

## What the team needs

- One team leader who can delegate (the lead).
- One developer (the builder).
- One QA member (the reviewer).

No skill has to be installed for this workflow.

## Making your own

Copy this folder, give it another `id`, and change the roles, steps and checks. A skill your workflow needs can go into a `skills/` folder next to `workflow.yaml`: it is then installed and used together with the workflow.

`crewly workflow validate <folder>` checks the file. `crewly workflow install <folder>` puts it on this machine.
