# Skills

Skills in this folder work on their own. You do not need Crewly to use them.

## Rule

- A skill goes in `skills/` only if it does not depend on Crewly and has been tested installed on its own.
- Skills that need Crewly stay in [`config/skills/`](../config/skills/).

## What is here now

| Skill | What it does |
| --- | --- |
| [`daily-signal`](./daily-signal) | A personal daily newspaper on any topic, written as a local HTML report. No paid API keys. |

Install it with:

```bash
npx skills add stevehuang0115/crewly --skill daily-signal
```
