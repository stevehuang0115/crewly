# AutoTaste (`autotaste`)

A bilingual (Chinese + English) + spoken-script writing skill that removes AI-sounding phrasing and structural slop while locking every fact, number, date, URL, and certainty level.

Works standalone with Claude Code, Codex, Cursor, or any coding agent — **no Crewly installation required**.

> **Honest boundary:** This skill makes drafts read more like a real human wrote or spoke them. It does **not** claim to bypass or defeat "AI detectors."

## Install

```bash
npx skills add stevehuang0115/crewly --skill autotaste
```

## What's Included

- **`SKILL.md`** — 4-level priority hierarchy (Facts & Certainty > Direct Quotes > Author Voice > Natural Rhythm), 3 modes (`zh-post`, `en-post`, `zh-spoken`), anchor-sentence calibration, 4-step workflow, and 10-point self-check.
- **`references/zh-tells.md`** — Native Simplified Chinese AI tells (corporate buzzwords, translationese, hollow openers, forced triads, assistant filler) plus a technical-term protection whitelist.
- **`references/en-tells.md`** — English anti-slop guide (inanimate-subject agency, binary contrasts, rule-of-three padding, em-dash density, pull-quote closers, stock LLM vocabulary).
- **`references/spoken-scripts.md`** — Dedicated rules for talking-head / teleprompter spoken scripts (chronological storytelling, spoken connectors, avoiding staccato bursts, keeping everyday work terms natural).
- **`scripts/de_ai_check.py`** — Zero-dependency Python CLI for:
  - Single-file AI-tell & rhythm scan (`--mode zh-post | en-post | zh-spoken`)
  - Mandatory **Fact-Lock Diff** (`--compare orig.md rewrite.md`) that fails with exit code `2` if any number, currency amount, percentage, date, or URL was dropped or altered.
- **`scripts/test_de_ai_check.py`** — Unit test suite.

## Quick Start

```bash
# 1. Scan a draft for AI tells
python3 scripts/de_ai_check.py draft.md --mode en-post

# 2. Verify a rewrite preserved every number, date, and URL
python3 scripts/de_ai_check.py --compare draft.md rewrite.md --mode zh-spoken

# 3. Run unit tests
python3 -m unittest discover -s scripts -p 'test_*.py' -v
```

## Requirements

- **Python 3.9+** (standard library only, zero external packages, zero network calls)

## Credits

Written in our own words; inspired by open-source writing & anti-slop ideas from `blader/humanizer`, `op7418/Humanizer-zh`, `hardikpandya/stop-slop`, `LifelongLazyLearner/qu-ai-wei`, and `Aboudjem/humanizer-skill` (all MIT).

## License

MIT — built by [Crewly](https://crewlyai.com).
