# Motion Design Method

Goal: every deck gets motion that **expresses its own message**, not a re-skin of a previous deck. Design motion per slide from the meaning, then compose it from the engine primitives in `resources/template.html` (`data-m`, `data-stagger`, `data-split`, `data-t`, `.draw`, `M.tween`, `M.seq`, `M.path`, `M.loop`, easings).

---

## 1. Pick a Motion Personality (Whole Deck)

| Personality | Theme token | Tempo | Easing | Entrances | Transitions | Ambient | Fits |
|---|---|---:|---|---|---|---|---|
| **Calm** | `clean-light` / `soft-pastel` | 1.0 | `--out`, `--io` | up, fade, draw | push (default) | gentle loops, shimmer | team updates, all-hands |
| **Cinematic keynote** | `cinematic-dark` / `clean-dark` | 1.2 | long `--io` | blur, rise, zoom | zoom, blur | glows, slow drift, parallax | launches, vision talks |
| **Editorial** | `editorial-warm` / `minimal-mono` | 1.3 | `cubic-bezier(.16,1,.3,1)` | wipe, rise (split words) | fade | almost none; let type breathe | strategy, narrative, exec |
| **Bold / graphic** | `bold-block` | 0.9 | ioCubic, hard cuts | wipe, left/right, drop | none / up | color floods, sliding bands | kickoffs, culture, marketing |
| **Playful** | `playful` (+ any palette) | 0.85 | spring, back | pop, drop, swing | up | bouncing, wiggles | celebrations, education |
| **Technical / data** | `clean-dark` / `minimal-mono` | 0.9 | ioCubic | wipe, draw, counters | fade | tokens on paths, ticking metrics | eng reviews, dashboards |

Motion level from Design Intake scales this:
- **none** → `<body data-motion="none">` (static deck)
- **subtle** → fade/up only, no ambient loops
- **expressive** → full toolkit, ≤ 1 loop per slide
- **cinematic** → slower tempo, blur/zoom transitions, depth (glows, layered motion)

Set with `<body data-theme="...">`; tune `--tempo`, `--out`, `--radius` per deck. Create a new token block when the user brings brand colors/fonts.

---

## 2. Map Each Slide's Message → Motion Metaphor

Ask: *"What changes, moves, or connects in this idea?"* Then choose the metaphor:

| Message type | Motion metaphor | Primitives |
|---|---|---|
| Growth / adoption / scale | fill, count up, multiply, grid lighting up | counters, bar `width`, `data-stagger` grid with `pop`, donut `dashoffset` |
| Before → after / transformation | morph, merge, wall dissolving, swap | `M.tween` on positions/widths, blur-out old, `data-m="blur"` in for new |
| Comparison / tension | split screen, push apart then reconcile | two columns `left` / `right` entrances, divider line `.draw` |
| Process / pipeline / journey | token traveling a path, steps lighting | `.draw` path + `M.path` + `M.loop`, checkpoints pulse on arrival |
| Hierarchy / priority / focus | zoom in, hero → dock, dim the rest | `zoom`, scale transform + `.docked` hook, others `opacity: .35` |
| System / network / ecosystem | nodes appear, links draw, packets flow | `data-stagger` nodes `pop`, link `.draw`, dots on links via `M.loop` |
| Cycle / loop / flywheel | rotation, orbit, pulse around a ring | ring `.draw`, pulse via `M.path` on a circle path, speed by state |
| Time / roadmap | scrubbing timeline, playhead, cards dropping onto dates | `wipe` along x, `drop` cards with `--d` by date |
| Risk / quality / gates | blockers, checkmarks, stop-and-go | token pauses (`M.seq` waits), gate fill + check `pop`, ripple ring |
| Big single number | slam / count / reveal from mask | `rise` or split chars, counter with `ease: 'io'`, ripple ring |
| Quote / principle | type-led, word-by-word | `data-split="words"` `rise` / `blur`, nothing else moving |
| Call to action | momentum forward, arrows nudging, demo typing | typewriter, nudge loop on arrows, `left` entrances in reading order |

Invent beyond the table when the content suggests it (e.g., a funnel that literally narrows, a bridge building plank by plank, a map drawing routes).

---

## 3. Write a Motion Brief Before Coding

For each slide, write one row (share it with the user for decks > 6 slides):

| Slide | Message (1 line) | Metaphor | Build 1 → 2 → 3 | Entrance styles | Ambient loop | Transition |
|---|---|---|---|---|---|---|
| `s-growth` | Weekly active readers doubled | grid lighting up | title+number → grid → new readers pulse | rise (number), pop (dots) | random pings | push |
| `s-review` | Automated checks catch regressions | token through gates | track draws → token runs → check cards | draw, fade | token loop | fade |

---

## 4. Choreography Rules

- **One focal motion per build.** Everything else is supporting (smaller, faster, later).
- **Three tiers of timing:** focal (`0–0.3s`), supporting (`0.3–0.9s`, stagger `60–120ms`), ambient (after `~1.5s`).
- **Direction carries meaning:** left→right = progress; up = growth; down = drop/decline; inward = focus; outward = spread.
- **Continuity across builds:** move existing elements to new positions instead of replacing them (`hero → dock`, lanes merging, loops shrinking to make room).
- **Ambient ≤ 1 per slide:** seamless, `≤ 10s` period, gated with `M.loop` / `.active`.
- **Variety budget:** no two consecutive content slides share the same primary entrance *and* layout; vary slide transitions at act boundaries only (keep within an act consistent).
- **Restraint:** if motion doesn't add meaning, use `fade`. Text paragraphs never fly.
- **Accessibility & static capture:** always respect `prefers-reduced-motion: reduce` and `?static=1` (all motion jumps cleanly to its end state).

---

## 5. Recipes (Compose, Don't Copy)

```js
// Count + ripple when a build lands
HOOKS['s-big'] = function (b) {
  if (b === 1) M.tween({ from: 0, to: 1, ms: 900, onUpdate: function (k) { ring.setAttribute('r', 60 + 80 * k); } });
};

// Morph a bar chart from "before" to "after" on build 2
HOOKS['s-ba'] = function (b) {
  bars.forEach(function (el) {
    M.tween({ from: +el.dataset.w0, to: +(b ? el.dataset.w1 : el.dataset.w0), ms: 1200,
      onUpdate: function (w) { el.style.width = w + '%'; } });
  });
};
```

CSS-only ideas: `clip-path` reveals (`circle(0%) → circle(75%)` for spotlight), `mask-image` gradients for fades, `filter: blur()` for depth-of-field, `perspective` + `rotateY` card flips, `offset-path` for simple path motion, `@keyframes` with percent timelines for multi-step loops.

### Purposeful 2D / 3D Interactive Scene Contract
Only add an interactive Canvas, SVG, or locally bundled Three.js scene when live controls or physics clarify the concept better than a static diagram. Follow `mountScene(container) -> { play(), setStage(n), reset(), pause(), dispose() }`, call `e.stopPropagation()` on sliders/buttons inside slides, bundle any optional library locally (no CDN or external network requests), and gate all rendering via `M.loop`.

---

## 6. Self-Check After Building

- Does each slide's motion make the point *without* narration? If not, simplify.
- Did two adjacent slides end up with the same motion? Change one.
- Screenshot every build (`?static=1`) and test at least one alternate theme (`?theme=...`) to verify token hygiene.
