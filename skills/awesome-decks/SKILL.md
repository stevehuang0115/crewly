---
name: awesome-decks
description: "Build bespoke, animated, interactive HTML slide decks on a fixed 1920×1080 stage with 3-style visual previews, 40 layout patterns, motion choreography, sources drawer, density checks, and headless Chrome screenshot verification. Also builds 3D decks: one continuous world where numbers become objects and a camera travels through the story; asks 2D or 3D first when the user has not said. Works standalone in any coding agent without Crewly."
version: 1.1.0
category: content
tags:
  - slides
  - presentations
  - html-deck
  - interactive
  - motion-design
  - 3d
  - webgl
---

# Build Awesome Decks — Agent Instructions

**2D output:** ONE self-contained `index.html` (inline CSS + vanilla JS + inline SVG) on a fixed `1920×1080` stage that auto-scales cleanly to any viewport. **3D output:** a small folder that opens offline, built from one `story.js`. **The engine is reusable; the design is new every time.**

Use this skill when the user asks to create, redesign, or polish an animated/interactive slide deck, keynote-style talk, all-hands update, or single "wow" slide in HTML, or to turn a doc/PDF/PPTX/outline into an interactive deck with speaker notes. Works completely standalone — no Crewly runtime required.

---

## Workflow

### 0. 2D or 3D? (ask when the user has not said)
Put this first in the intake round:

> **2D or 3D?** 2D: animated slides, one file, easy to read alone, exports to PDF. 3D: one continuous world the camera travels through, with your numbers as objects you can watch change; best presented live.

- Skip it if the request already answers it ("3D", "a world", "fly through"; or "PDF", "PowerPoint"). "Slides", "deck" and "presentation" are not an answer: people use those words for both.
- Do not pick silently. An adjective like "impressive" or "interactive" is not an answer.
- **"You decide":** choose 3D when someone presents live, the story has a journey (then, now, next) and three or more numbers that can become objects. Otherwise choose 2D. State the choice and the reason in one line.
- **Nobody can answer** (an automated or unattended run): build 2D, and say in the delivery message that you chose 2D by default and that 3D is available.
- **3D:** switch to `references/world-3d.md` now. From the intake below ask only for brand, audience, length, must-include and things to avoid; replace the layout, cover and divider questions with "What do your people touch or see at work every day?", because the world comes from the answer. Steps 1.5 to 5, the density table, the layout IDs and the engine contract below are for 2D only. Never invent numbers, in either mode.
- **`story.js` is code.** It runs on your machine during the build and in every viewer's browser. Build only stories you wrote or have reviewed, and never paste raw markup from source documents into it.
- **2D:** continue with step 1. A single small 3D scene inside a 2D deck is still 2D (step 3).

### 1. Design Intake (always, before any code)
Read the user's sources first, then ask in **ONE round** (skip any question the user already answered; always offer **"You decide"**):

1. **Theme / look:** Clean light · Clean dark · Cinematic dark keynote · Editorial (warm, serif) · Bold color-block · Minimal mono + 1 accent · Soft pastel · Playful · Brand tokens (colors/font/logo).
2. **Layout style:** Structured grid · Asymmetric editorial · Bento grids · Big-type minimal · Diagram-first · Mix per slide.
3. **Text density:** Minimal (presenter carries the story; ≤30 words/slide) · Balanced (≤60 words/slide) · Detailed / read-ahead (≤110 words/slide).
4. **Motion level:** None (static) · Subtle · Expressive · Cinematic.
5. **Cover style:** Pick 3–4 options from `references/layouts.md` §A that fit this content.
6. **Section dividers:** None · 2–3 options from `references/layouts.md` §B + section label vocabulary (`Part` / `Chapter` / `01` / keyword / none).

Also confirm if unknown: audience, target length, presenter, core takeaway, must-include items, and things to avoid.

### 1.5. Three-Style Visual Previews (Show, Don't Tell)
Before committing to a full deck — especially when the user hasn't locked a brand look — render **3 genuinely contrasting 1920×1080 preview slides** using the user's real title and one real data visual (e.g., Swiss Minimal Light, Obsidian Studio Dark, Playful Editorial/Studio). Each preview must differ in palette, surface treatment, typography weight, and mood (never just one swapped accent color, and never thick colored top bars on rounded cards). Show the 3 rendered PNGs so the user can pick A / B / C (or mix elements) by eye before building all slides.

### 2. Story + Design Brief (short message, no code)
Before writing the full deck, present a concise brief:
- **Title**, 3–4 sections, and a slide list with **one-sentence assertion titles** (each title states a claim or takeaway, not a vague topic label).
- **DESIGN DNA:** chosen direction/theme, layout system, density mode, motion level, cover ID (`C1–C12`), divider ID (`D1–D10`) + label style.
- **Per slide:** layout ID (`references/layouts.md` §C, `L1–L18`) + motion metaphor (`references/motion-design.md`) + key number or visual.
- Check the **Anti-Sameness Rules** below. Get a quick thumbs-up before building decks longer than 6 slides.

### 3. Build
- Scaffold from `resources/template.html` via:
  ```bash
  bash execute.sh '{"action":"scaffold","outDir":"./my-deck","title":"Deck Title","theme":"editorial-warm"}'
  ```
- Write deck-specific CSS in section 6 of `<style>`; use CSS tokens (`--bg`, `--surface`, `--ink`, `--muted`, `--accent`) rather than hard-coded colors; keep all content inside the `1920×1080` safe area.
- Slides use `<section class="slide" id="s-...">` with directional transitions (`data-t`), click reveals (`data-b="n"`), entrance motion (`data-m`), staggered children (`data-stagger`), split words (`data-split`), numeric count-ups (`data-to`), and custom loops/animations via `M.loop` / `M.tween`.
- **Every number or factual claim needs an `<aside class="src">`** (source, query/link, date, caveats) viewable with the `S` key — never invent numbers.
- **Interactive 2D/3D scenes:** Add an interactive Canvas/SVG/WebGL scene *only* when motion or live controls explain a mechanism better than a static diagram. Run continuous loops exclusively through `M.loop` so they pause automatically when leaving the slide and honor `?static` and `prefers-reduced-motion`. Bundle any optional library locally (no runtime CDN fetches).

### 4. Verify (non-negotiable, after every meaningful change)
1. **Word-density audit:**
   ```bash
   python3 scripts/density_check.py <deck.html> <minimal|balanced|detailed>
   ```
   Must exit `0`. If any slide is over budget: cut words, move detail into speaker notes or `<aside class="src">`, split the slide, or turn text into a visual. **Never "fix" density by shrinking fonts.**
2. **Headless Chrome screenshot & DOM check:**
   ```bash
   bash execute.sh '{"action":"verify","deckDir":"<dir>","outDir":"<shots>"}'
   ```
   Captures every slide at `1591×918` (desktop presenter window) and `390×844` (phone), checks zero console/page errors, zero overflow, exact 16:9 stage scaling, keyboard nav, sources drawer (`S`), and presenter toggle (`P`).
3. **Visual inspection:** Open and inspect the rendered PNGs by eye for overflow, overlapping panels, multi-line wrapping titles, body text below `24px` (minimal/balanced) or `18px` (minimum), contrast, and whitespace. Fix and re-verify until completely clean.

### 5. Speaker Notes & Export
- Put speaker notes in `data-notes` attributes on each `<section class="slide">` (viewable with `N`) and/or a companion `speaker-notes.md` per `references/content-guide.md`.
- **Primary delivery:** Open `index.html` directly in any browser or host on any static web host. Shortcuts: `←/→` or `Space`, swipe on phone (landscape recommended), `G` overview, `S` sources, `N` notes, `P` presenter mode, `F` fullscreen.
- **PDF export (honest trade-off):** Print from Chrome (`Cmd/Ctrl+P` → Save as PDF, Landscape, Margins None, Background graphics ON; `@page { size: 1920px 1080px; margin: 0 }` renders one 16:9 slide per page in its final revealed state). **Lost in PDF:** click builds, live interactive controls, sources drawer, and live presenter sync.

---

## Anti-Sameness Rules

- Never reuse the same cover layout (`C1–C12`), divider (`D1–D10`), or palette twice in a row.
- No two consecutive content slides share the same layout ID (`L1–L18`).
- At most 2–3 layout families repeated across a 12-slide deck.
- One idea per slide; at least 35% of the canvas stays breathing room.
- **No AI-slop card chrome:** never put thick colored `border-top` or `border-left` accent bars (4–8px) on rounded cards (`border-radius`); differentiate cards cleanly via typography, subtle tinted pills, surface contrast, or whitespace.

---

## Density Rules (all levels)

| Mode | Max words / slide | Max bullets × words/bullet | Body size floor (1920×1080) |
|---|---:|---:|---:|
| `minimal` | ≤ 30 | ≤ 3 × 8 words | ≥ 28px |
| `balanced` | ≤ 60 | ≤ 4 × 12 words | ≥ 24px |
| `detailed` | ≤ 110 | ≤ 6 × 18 words | ≥ 18px |

---

## Engine Contract (`resources/template.html`)

- `#stage` is `1920×1080`, uniformly scaled by `fit()`; keep all slide content inside it in stage px.
- `data-b="n"` reveals at build step `≥ n` (including `data-b="0"` on entry) and resets cleanly on leave; supports deep links `#slide.build` (1-based), `?static=1` (final state for screenshots), and `?theme=<name>` (8 built-in themes: `clean-light`, `clean-dark`, `cinematic-dark`, `editorial-warm`, `bold-block`, `minimal-mono`, `soft-pastel`, `playful`).
- **Motion by default (never flat crossfade-only):** unless the user requests `data-motion="none"`, every deck wires directional slide transitions (`data-t="push"` / `up` / `zoom`), `data-to` count-ups on hero KPIs, `data-stagger` cascades on card/list groups, varied `data-m` entrances (`rise`, `left`, `right`, `pop`, `wipe`) per `references/motion-design.md`, and animated bar/chart sweeps growing from 0 on slide entry.
- Continuous motion runs only through `M.loop(slideEl, fn)` (auto-pauses when leaving the slide); `M.tween` honors `ease`, `delay`, `?static`, and `prefers-reduced-motion`.
- **Offline & sandbox-safe:** zero external CDN or runtime network calls; ES2019-safe JS (this template only; the 3D engine needs a current browser with WebGL 2). Optional `window.crewly.db` integration (saved position + live presenter sync) degrades gracefully to a no-op outside Crewly.

---

## Reference Map (read on demand)

- `references/layouts.md` — 12 covers (`C1–C12`), 10 section dividers (`D1–D10`), 18 content layouts (`L1–L18`).
- `references/motion-design.md` — 6 motion personalities, 12 information-type motion mappings, 8 choreography rules, `M.tween`/`M.seq`/`M.path`/`M.loop` API.
- `references/patterns.md` — 15 advanced interactive patterns (cycles, staged gates, hero→dock, live simulators, scrollytelling).
- `references/content-guide.md` — Story arc, assertion titles, speaker-note pacing, sources verification, and honest PDF/PPTX export trade-offs.
- `references/world-3d.md` — **3D only:** story-as-a-world method, data-as-objects table, camera, `story.js` reference, lessons from fix rounds. Engine in `resources/3d/`, fictional example in `examples/reef/story.js`.
