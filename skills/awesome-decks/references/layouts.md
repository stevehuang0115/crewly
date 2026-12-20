# Layout Gallery

Pick deliberately; **do not default to the first option or to the last deck you built.** Each recipe gives the look, when it fits, and the key build idea. Combine with any theme token set in `resources/template.html` (`.safe`, `.body`, `.grid`, `.row`, `.col`, `.t-*`, `.panel`).

---

## A. Covers (pick one; vary across decks)

| # | Name | Look | Fits | Build idea |
|---|---|---|---|---|
| C1 | **Giant type** | Title at `.t-mega` filling 70% width, bottom-left; tiny meta top-left | Bold statements | Words `rise` via `data-split` |
| C2 | **Split block** | Left 45% solid accent panel with title in `--bg` color; right side a single keyword/number or geometric visual | Strategy, brand, systems | Panel `wipe`, title `rise` after |
| C3 | **Centered minimal** | Short title centered, one-line subtitle, generous air; thin rule underneath | Executive, editorial | `blur` → sharp; rule `.draw` |
| C4 | **Kinetic word** | `"We build ___"` with the last word cycling through 3–4 words | Vision, product | `M.loop` swaps words with `rise` every 1.6s |
| C5 | **Data cover** | One hero number + label is the cover (`"90% adopted"`) with a faint chart behind | Updates, results | Counter + chart `.draw` |
| C6 | **Tile mosaic** | 3×4 grid of colored tiles / mini-icons; title overlays one big merged tile | Multi-team, ecosystem | Tiles `pop` in stagger, then title |
| C7 | **Diagonal band** | A rotated color band (`-8deg`) crossing the stage with the title riding it | Energetic, kickoff | Band `wipe`, then title `left` |
| C8 | **Gradient mesh** | Full-bleed soft radial gradients (2–3 accent blobs, blurred) + crisp ink title | Keynote, launch | Blobs drift slowly (`M.loop`), title `blur` |
| C9 | **Photo / illustration-led** | Full-bleed image (user-provided) with a dark scrim and title bottom-left | Storytelling | Subtle slow zoom, title `up` |
| C10 | **Question cover** | A provocative question as the title (`"What if every workflow ran itself?"`) | Provocations | Chars split, caret blink |
| C11 | **Timeline strip** | Thin horizontal line with dated ticks; title above, `"today"` marker pulses | Roadmap, retrospective | Line `.draw`, ticks stagger |
| C12 | **Frame / border** | Title inside a large rounded frame or crop marks, editorial feel | Editorial, design | Frame `.draw` (rect path), title `fade` |

Presenter/byline: name + handle in small type; avatar optional (clean circle).

---

## B. Section Dividers (pick one style for the whole deck, or "none")

**Section label vocabulary** (ask or choose deliberately; do not repeat the same label style every deck): `Part 1` · `Chapter one` · `01` · `I` · `Step 1` · a single keyword (`WHY` / `HOW` / `NOW`) · a question · no label.

| # | Name | Look | Build idea |
|---|---|---|---|
| D1 | **Color flood** | Whole stage floods with the section accent color; title in `--bg` | Full-bleed `wipe` / clip-path circle grow |
| D2 | **Agenda zoom** | Re-show the agenda list; current item scales up and the rest fade | Items stay in place; current gets `.t-xl`, others `opacity: .25` |
| D3 | **Giant outline numeral** | Huge outlined number (`-webkit-text-stroke`) bleeding off the edge, title beside it | Numeral `left` slow, title `rise` |
| D4 | **Map / progress path** | A path with N stops; traveler marker moves to this section's stop | `.draw` + marker moves to stop `k` |
| D5 | **Quote divider** | One-line quote or provocation framing the section, small label above | Words `blur` stagger |
| D6 | **Title only** | Section title centered at `.t-hero`, nothing else | `zoom` transition, `rise` title |
| D7 | **Split reveal** | Two panels slide apart (like doors) revealing the section title | Panels `translateX` out, title `fade` |
| D8 | **Keyword stack** | Section keyword repeated in 5 rows, fading top→bottom, one row highlighted | Rows stagger `left` |
| D9 | **Image band** | Horizontal photo/illustration band with the title overlapping its edge | Band `wipe`, title `up` |
| D10 | **None** | No dividers; use a small persistent section label in the top-left corner | — |

---

## C. Content Layouts (vary; do not repeat the same layout on adjacent slides)

| # | Name | Structure | Best for |
|---|---|---|---|
| L1 | **Hero number** | One number at `.t-mega`, 1 line of meaning, 1 line of source | Single key metric |
| L2 | **Number + breakdown** | Number left 40%, bars/list right 60% | Metric with segments |
| L3 | **Statement** | One sentence at `.t-xl`, nothing else (optional highlight on 2 words) | Principles, transitions |
| L4 | **Two-up compare** | 50/50 columns, before/after or A/B, vertical divider line | Comparisons |
| L5 | **Three-up cards** | 3 equal cards: icon/tag, 2–3 word title, ≤12 words body | Options, pillars |
| L6 | **Bento grid** | 1 big tile + 3–4 small tiles of different sizes (CSS grid areas) | Mixed proof points |
| L7 | **Asymmetric editorial** | 1/3 column with label + title, 2/3 column with visual or text, generous margins | Narrative slides |
| L8 | **Full-bleed visual** | Diagram, canvas, or interactive scene covers the stage; title in corner, callouts point to parts | Systems, interactive demos |
| L9 | **Diagram center** | Central SVG diagram (loop, funnel, flow, Venn), 2–3 labels around | Processes, mental models |
| L10 | **Horizontal timeline** | Line across the middle, 4–6 milestones alternating above/below | Roadmap, history |
| L11 | **Vertical steps** | Numbered steps stacked left, detail panel right updates per build | How-to, sequential workflow |
| L12 | **Quote** | Large quote (serif ok), attribution, optional portrait | Voice of customer / insight |
| L13 | **Matrix 2×2** | Axes + quadrants; items pop into quadrants per build | Prioritization, trade-offs |
| L14 | **Table-lite** | 3–5 rows × 3 cols, big type, row highlight per build | Structured comparisons |
| L15 | **Spotlight** | Dimmed slide, one element highlighted with a circular spotlight (`clip-path`) | Focus moments |
| L16 | **Hero → dock** | Key element big & centered on build 1, docks to a side as details arrive | Goal → plan |
| L17 | **Wall of logos/names** | Grid of names/components lighting up per build | Breadth, ecosystem |
| L18 | **Live demo frame** | Device/browser frame with an animated mock or live interactive widget | Product, AI agents |

**Grid tips:** Content safe area is `x: 112..1808`, `y: 240..992` (below the title). Use a 12-column mental grid (`grid-template-columns: repeat(12, 1fr)`) and span `4/8`, `5/7`, or `3/9` for intentional asymmetry.

---

## D. Closings

`Single CTA` (one action at `.t-xl` + how) · `Recap three` (3 short lines that build) · `Question back to audience` · `Return to cover` (cover visual with the answer replacing the question) · `Thank you + contacts` (small) · `Next steps timeline`.

---

## E. Chrome Options (persistent UI)

`none` · `page number only` (default, bottom-right) · `thin footer line with deck name` · `section label top-left` · `custom brand bar` (only when the user asks for brand styling).

---

## Anti-Sameness Checklist

- Cover, divider style, and at least **60%** of content layouts differ from the last deck you built.
- No more than **2 slides in a row** with the same layout ID.
- At least **1 breathing slide** (`L1`, `L3`, `L12`, or `D6`) per act/section.
- Every layout choice follows from the content (number → `L1`/`L2`, comparison → `L4`/`L13`, process → `L9`/`L10`/`L11`), not from habit.
- Record the chosen IDs in the `DESIGN DNA` comment at the top of `index.html`.
