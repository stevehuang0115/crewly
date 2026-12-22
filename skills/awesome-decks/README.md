# Build Awesome Decks (`awesome-decks`)

Build bespoke, animated, interactive HTML slide decks on a fixed `1920×1080` stage — with 3-style visual previews, 40 layout patterns, motion choreography, click builds, sources & speaker-notes drawers, word-density audits, and headless Chrome screenshot verification.

Decks come in two kinds, and the skill asks which you want if you do not say:

- **2D** — animated slides in one HTML file. Reads well alone, exports to PDF.
- **3D** — one continuous world. A guide leads the audience from station to station, and the numbers are objects: 640 blocks become a fish, then three towers. Best presented live. Works offline, by swipe on phones, and falls back to images without WebGL.

Works standalone with Claude Code, Codex, Cursor, or any coding agent — **no Crewly installation required**.

## Install

```bash
npx skills add stevehuang0115/crewly --skill awesome-decks
```

## What's Included

- **`SKILL.md`** — End-to-end workflow: 1-round design intake → 3 contrasting visual style previews → story & Design DNA brief → build → density + visual verification → delivery/PDF export.
- **`resources/template.html`** — Reusable `1920×1080` presentation engine with 8 themes (`clean-light`, `clean-dark`, `cinematic-dark`, `editorial-warm`, `bold-block`, `minimal-mono`, `soft-pastel`, `playful`), directional transitions (`data-t`), click builds (`data-b`), entrance primitives (`data-m`), staggered reveals (`data-stagger`), split-text (`data-split`), numeric count-ups (`data-to`), `M.tween`/`M.seq`/`M.path`/`M.loop`, `S` sources drawer, `N` speaker notes, `G` overview grid, `P` presenter mode, `@page` 16:9 landscape PDF export, and portrait-phone rotate hint.
- **`references/`** — 40 layouts (`layouts.md`), motion design choreography (`motion-design.md`), 15 interactive patterns (`patterns.md`), and narrative/sourcing guide (`content-guide.md`).
- **`resources/3d/`, `references/world-3d.md` & `examples/reef/`** — 3D engine, object library and starter story; the method and `story.js` reference; and a fictional 22-step example. three.js is vendored, so there is no npm install.
- **`execute.sh` & `scripts/`** — Deterministic helpers:
  - `scaffold`: creates a fresh deck from `template.html` with HTML-escaped titles, theme validation, and overwrite protection.
  - `density_check.py`: enforces `minimal` (≤30w), `balanced` (≤60w), or `detailed` (≤110w) word budgets per slide.
  - `verify-deck.mjs`: captures `1591×918` desktop + `390×844` phone screenshots in headless Chrome and checks keyboard nav, presenter toggle, sources drawer, console/page errors, and overflow.
  - `deck3d.mjs`: 3D scaffold, build, fallback stills, and a full check in headless Chrome (forward/back, fast keys, touch, six screen sizes, no-WebGL fallback, no network requests).

## Quick Start

```bash
# 1. Scaffold a new deck
bash execute.sh '{"action":"scaffold","outDir":"./my-deck","title":"Quarterly Review","theme":"editorial-warm"}'

# 2. Check word density
bash execute.sh '{"action":"density-check","file":"./my-deck/index.html","mode":"balanced"}'

# 3. Capture screenshots & run interactive checks (requires Chrome + Node 18+)
bash execute.sh '{"action":"verify","deckDir":"./my-deck","outDir":"./my-deck-shots"}'

# 4. 3D: scaffold ("example":true starts from the reef), build, render fallback stills, verify
bash execute.sh '{"action":"scaffold","dimension":"3d","outDir":"./my-world"}'
bash execute.sh '{"action":"build-3d","deckDir":"./my-world","outDir":"./my-world-out"}'
bash execute.sh '{"action":"stills-3d","deckDir":"./my-world-out"}'
bash execute.sh '{"action":"verify-3d","deckDir":"./my-world-out","outDir":"./my-world-shots"}'

# 5. Run the test suite
python3 -m unittest discover -s scripts -p 'test_*.py' -v
```

## Requirements

- **Python 3.9+** (for `scaffold` and `density_check.py`)
- **Node.js 18+** + **Google Chrome / Chromium** (only for `verify` headless screenshots)
- **Node.js 22+** + **Chrome with WebGL 2** for the 3D commands (`CHROME_PATH` if Chrome is elsewhere)
- Built 2D decks are self-contained offline HTML files; 3D decks are a small offline folder (any optional library is bundled locally; no runtime CDN calls).

## License

MIT — built by [Crewly](https://crewlyai.com). three.js is included under its own MIT licence (`resources/3d/vendor/THREE-LICENSE.txt`).
