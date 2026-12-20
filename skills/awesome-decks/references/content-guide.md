# Content Guide

Great slides start with clear thinking, not CSS.

---

## 1. Story
- **One takeaway** for the whole talk; put it in the intro subtitle and repeat it in the close.
- **3–4 acts**, each optionally opened by a divider slide. Classic arc: *Where we are → Where we're heading → The mindset / how → What you do this week*.
- **Assertion titles:** every slide title is a single-line sentence stating the takeaway (e.g., `"A 1° error grows from 17 cm to 6,710 km over distance"`).
- **One idea per slide:** ≤ 4 cards, ≤ 6 bullets, ≤ ~12 words per bullet (stricter in `minimal` mode).
- **End with a concrete call to action** (*this week / this Friday*), not a generic summary.
- **Timing guide:** `~45–60s` per content slide, `~5s` per divider; a 10-minute talk ≈ `10–12` content slides.

---

## 2. Data Integrity
- Every number on screen must trace to a source listed in that slide's `<aside class="src">` (system / query / link, snapshot date, population, caveats). Use exact counts (`"128 of 142"`).
- If a number cannot be verified, drop it or move it to the `.src` aside under **Dropped**.
- Label illustrative data explicitly (`"Illustrative — replace with your baseline"`).
- Keep numbers consistent across slides (same snapshot date, same population definition).
- Avoid unpublished targets or sensitive internal staffing/financial figures — describe the concrete capability or outcome instead.

---

## 3. Wording
- Prefer clear, general examples over niche internal jargon on concept slides (e.g., `"New-user onboarding"` instead of an internal system code).
- Represent all relevant teams fairly when the audience is a whole organization; ask the user for wins from teams that are missing.
- Keep product and brand naming consistent across every slide; change names only when the user asks.

---

## 4. Density Budgets (Enforced by `scripts/density_check.py`)

| Mode | Body words / slide | Title max words | Max bullets × words/bullet | Best for |
|---|---:|---:|---|---|
| `minimal` | ≤ 30 | ≤ 10 | ≤ 3 × 8 words | Live keynotes, stage talks |
| `balanced` | ≤ 60 | ≤ 12 | ≤ 4 × 12 words | Demos, reviews, shared pitches |
| `detailed` | ≤ 110 | ≤ 14 | ≤ 6 × 18 words | Read-ahead memos, async handouts |

Mark optional hover/click-to-reveal detail with `data-extra` to exclude it from visible slide density (use sparingly). Never "fix" density by shrinking fonts below `24px` (`minimal`/`balanced`) or `18px` (`detailed`).

---

## 5. Speaker Notes Format (`speaker-notes.md`)
1. **Header:** total time, deck link, controls.
2. **Pacing table:** `section · slides · duration · target clock`.
3. **Per slide:** `### Slide NN · <Title>` (`m:ss – m:ss`), quoted script bullets, and `**[Click →]**` placed exactly where builds advance (click count must equal the slide's builds).
4. **Q&A cheat sheet:** every number with its exact source.
5. **Final diff check:** before finishing, re-read `index.html` and diff every label and number against `speaker-notes.md` so they match 1:1.

---

## 6. Honest Output & Export Trade-offs
- **Standalone HTML (default):** Full fidelity — open `index.html` directly in any browser or host on any static host (GitHub Pages, Netlify, Vercel, or optional Crewly App). Preserves the fixed `1920×1080` stage, click builds, interactive 2D/3D scenes, `S` sources drawer, and (when hosted in an environment providing `window.crewly.db`) saved position and live presenter sync.
- **PDF export:** Print from Chrome (`Cmd/Ctrl+P` → Landscape, no margins, background graphics ON) or bundle `?static=1` screenshots. **What is lost:** click builds, animations, interactive widgets, sources drawer, and live presenter sync become static final-frame snapshots.
- **PPTX / Google Slides export:** Use Crewly's `slides-create` skill or `python-pptx` when Office/Slides co-editing is mandatory, embedding high-DPI PNG renders of complex visuals. **What is lost:** interactive scenes, motion choreography, build timing, and live mirroring.
