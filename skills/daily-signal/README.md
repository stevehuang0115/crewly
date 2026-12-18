# Daily Signal

A personal daily newspaper on any topic. Give it a focus (for example "biopharma" or "AI agents"); it finds and tests its own public sources (no paid API keys), then writes a sectioned local HTML report each day: a one-line summary per item, at most 3 top picks, past issues and a trend chart.

It is a Claude Code / Crewly skill. Open `SKILL.md` for the setup flow.

## Quick start
1. Install only this skill (works with Claude Code, Codex, Cursor, and other Agent Skills tools — no need to install Crewly):
   ```bash
   npx skills add stevehuang0115/crewly --skill daily-signal
   ```
   Or copy `skills/daily-signal` into your skills directory and point your agent at `SKILL.md`.
2. Ask your agent: "set up daily signal" and name your topic.
3. Optional: `bash scripts/install-schedule.sh --workspace ~/daily-signal --install` to run it daily.

## Notes
- No paid APIs. `GITHUB_TOKEN` is optional (higher GitHub rate limit).
- X/Twitter is not included (no reliable keyless access).

Built by the [Crewly](https://crewlyai.com) team. Crewly runs AI agent teams that use skills like this one.

License: MIT
