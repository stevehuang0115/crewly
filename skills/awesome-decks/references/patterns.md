# Pattern Catalog

> **Inspiration, not a style guide.** Reuse the *mechanics* (how a token follows a path, how lanes merge, how a hero card docks), and always restyle them with the current deck's own theme tokens and layout IDs from `references/layouts.md`.

All coordinates are **stage px** (`1920×1080`). Safe content area: `x: 96..1824`, `y: ~230..1000` (title at `y: 96`, subtitle at `y: 166`).

---

## 1. Build Reveals + Stagger (Every Slide)
```html
<div class="card" data-b="0" style="--d:.35s">...</div> <!-- shows on entry, 0.35s delay -->
<div class="tile" data-b="1" style="--d:.1s">...</div>  <!-- shows on next click -->
```
Only elements carrying `data-b` animate in; `[data-b].in` reveals them cleanly and resets on leave.

## 2. Counters
`<span class="count" data-to="90.1" data-dec="1" data-delay=".5" data-dur="2" data-pre="+">0.0</span>`
Runs when its `data-b` ancestor reveals; resets on leave; jumps immediately to the final value in `?static=1`.

## 3. Hero → Dock Card (`L16`)
Big and centered on build 0, glides and shrinks into its final slot when the next build lands:
1. Lay the element out at its **final** (docked) position and size (keeps resting text crisp).
2. Compute centered transform: `dx = 960 - (left + w/2)`, `dy = centerY - (top + h/2)` (`centerY ≈ 600–615`); `scale(1.8–1.9)` so it stays inside `y: 230..1000`.
```css
#s-x .goal { transform-origin: center; transform: translate(DXpx, DYpx) scale(1.9); transition: opacity .7s ease, transform 1.2s cubic-bezier(.4,0,.2,1); }
#s-x .goal.docked.in { transform: none; }
#s-x .goal:not(.docked) .pointer-text { opacity: 0; }
```
Scope with the slide ID so it outranks `[data-b].in { transform: none }`.

## 4. Staircase / Progression Path
SVG path with `pathLength="1"`, `stroke-dasharray: 1`, and a build hook that sets `strokeDashoffset = 1 - b / 3` so each click draws one more segment; cards placed at rising `top` values (`420 → 350 → 280`) with `data-b="1"`, `2`, `3`. Arrowhead fades in after the final step.

## 5. Four-Stage Spectrum + Hover Cards with Looping Micro-Animations
- Gradient line drawn with `dashoffset`, nodes pop with a bouncy spring easing, labels between nodes.
- Each card: kicker, title, big stat, then a `.swap` area where an ambient `.viz` loop fades out on hover and a concise bullet list staggers in (e.g., chat bubbles with typing dots, tiles popping into a library, a 24/7 radar sweep, a hub sending dots to nodes).

## 6. Dot Grid of People / Units
N `<i>` dots in a CSS grid (`grid-auto-flow: column`), staggered `transform: scale(0 → 1)` via `--dd` delay; active ones take accent color, "new" ones pulse with a subtle box-shadow halo; `M.loop` pings 2 random dots periodically only while the slide is active.

## 7. Donut + Glint
`<circle pathLength="100">` with `stroke-dashoffset: 100 → (100 - pct)`; a short bright dash (`stroke-dasharray: 3 97`) travels the arc on loop; a faint outer ring breathes with scale + fade.

## 8. Agenda Hopping Dot
`M.loop` timeline: glide along bar `i` (ease-in-out) → arc hop (`y = -sin(p * π) * 70`) with subtle squash & stretch → switch color at the apex → land on bar `i + 1`. Fades out after the last bar.

## 9. Analogy Lanes That Merge
Two lanes (then vs. now): two dashed boxes split left/right with a divider wall between them. On the next build, box 1 widens to full width, box 2 fades, icons translate to evenly spaced merged positions (staggered), the wall blurs out (`filter: blur(14px); scaleX(3); opacity: 0`), and caption A swaps to caption B.

## 10. Loop Graph with Pulse
A ring of N nodes (one optionally a human "judge" node), spokes, center label, and a glowing pulse traveling node→node with easing in/out of stops. Speed and hold time reflect automation level (`manual → copilot → autonomous`). Multiple loops can scale/reposition per build with curved dashed arrows carrying traveling dots between them.

## 11. Gated Pipeline with Token
Horizontal track `Draft → Check 1 → Build → Check 2 → Verify → Ship`. A glowing marker travels between milestones with short pauses; arriving at each checkpoint fills it, triggers a checkmark and ripple, and highlights the matching explanation card below. Runs via `M.loop` only while the slide is active.

## 12. Decision Flowchart with Traveling Token
Boxes, diamonds, and arrows with staggered fade-in; a token walks a scripted path, lighting the current node and recoloring at outcomes.

## 13. Three-Step CTA with Live Micro-Demos
Typewriter prompt → `"Ready"` reply chip; a progress meter pushing past a dashed quality bar over `v1 / v2 / v3` with a check badge (leave clearance above the bar); a hub fanning dots out to share targets.

## 14. Sources Drawer (`<aside class="src">`)
Place `<aside class="src">` inside any slide; pressing **`S`** toggles the drawer for the active slide. Use a compact table for multi-metric slides and mark caveats / `"confirm before presenting"` / dropped stats clearly.

## 15. Live Presenter Mirror & Saved Position (`window.crewly.db`)
Built into `resources/template.html`:
- **Saved position (`cfg/pos`):** Debounced write `{ slide, build, updatedAt }` when navigating (not following), restored on reload.
- **Live mirror (`live/state`):** Owner presses **`P`** or clicks **Present** → red `● Presenting` pill (default OFF on every load), writes `{ tab, slide, build, on: true, since, at }` on every click plus a **20s heartbeat**. Pressing **`P`** again writes `on: false` and frees viewers immediately. Followers see `● Following presenter`, have controls hidden and keys/taps locked (keeping `F` / `Esc`), jump to the presenter's exact `(slide, build)`, and unlock automatically after **60s** of silence. Newest presenter tab wins; public live talks require `--public-read live` approved by the owner.

---

### Animation Rules of Thumb
- Entrances: `0.7–1.2s` ease-out; moves: `1.0–1.6s` ease-in-out; stagger: `0.1–0.25s`.
- Gate ambient loops on `.slide.active` + `.in`; stop `requestAnimationFrame` work immediately when hidden.
- Keep every loop `≤ ~10s` and seamless (start and end states identical).
- Text inside scaled elements: author real layout sizes for the final resting state and apply `transform` only for the transient state so resting text stays razor-sharp.
