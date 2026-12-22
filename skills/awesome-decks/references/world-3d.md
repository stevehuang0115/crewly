# 3D: the story as a world

A 3D deck is one continuous place, not slides with 3D pictures. Each section is a station. The camera travels between stations, a guide character leads the way, and the numbers are physical objects that change shape as the story moves. If you could swap a scene for a flat chart without losing anything, redesign the scene.

You write one file, `story.js`. The engine handles layout, camera paths, captions, stepping, touch, fallback images and bundling.

**`story.js` is code, not data.** The build runs it in Node, and every viewer's browser runs it again. Text fields are inserted as HTML.
- Build only stories you wrote yourself or have read line by line. Never build one that arrived with a client's documents.
- Do not paste raw markup from source documents, web pages or emails. Retype the text, write `&`, `<` and `>` as `&amp;`, `&lt;` and `&gt;`, and add only the few tags you need (`<br>`, `<b>`, `<em>`, `<table>`, `<a href>`).
- Citing a web address in `src` is fine. Images and fonts must be files in `assets/`; the build rejects assets loaded from another host.

## 1. Workflow

1. **Read the sources and write the spine.** One sentence per step, each a claim. 12 to 27 steps suit a 10 to 25 minute talk.
2. **Pick the world from the client's own language.** Ask what the audience touches at work. The setting should make sense of floating stations and a path.

   | Topic | World | Path | Guide | Landmark |
   |---|---|---|---|---|
   | Marine project | sea floor islands | measuring tape | small submarine | jellyfish |
   | Logistics | sky harbours | conveyor | delivery rover | signal tower |
   | Finance | mountain camps | trail | survey rover | beacon |
   | Health | a garden at different hours | garden walk | your own small helper | a tree |

3. **Give every number a body** (section 3). Decide what one block, one figure or one tile stands for, and say it on screen.
4. **Send a short brief before building:** the world, the list of steps with station, object and motion, and the palette. Get a yes for decks over 6 steps.
5. **Scaffold, write `story.js`, build, render stills, verify, look at the images, fix, repeat.** Expect three or more rounds.

```bash
bash execute.sh '{"action":"scaffold","dimension":"3d","outDir":"/abs/src"}'          # add "example":true to start from the reef
bash execute.sh '{"action":"build-3d","deckDir":"/abs/src","outDir":"/abs/out"}'      # story checks + bundle
bash execute.sh '{"action":"stills-3d","deckDir":"/abs/out"}'                         # fallback images; repeat after every visual change
bash execute.sh '{"action":"verify-3d","deckDir":"/abs/out","outDir":"/abs/shots"}'   # several minutes: allow 10 for 22 steps
```

For fix rounds, `node scripts/deck3d.mjs verify <out> <shots> --quick` checks layout and fallbacks only.

Needs Node 22+ and Chrome (`CHROME_PATH` if it is elsewhere). No npm install. three.js is vendored with its licence in `resources/3d/vendor/`. `scaffold` and `build-3d` refuse to write into a folder that holds something else; pass `"force":true` only if you mean it. Deliver the whole `out` folder: `index.html`, `deck.js`, `stills/`, `assets/` if used, and the licence.

## 2. `story.js`

`window.STORY = { title, lang, chapters, brand, world, stations, beats, text? }`

- **brand**: `colors` (`primary primaryAlt pale paper c1 c2 c3 c4 ink wood dim glow`), `accent` (big numbers), `accentText` (small accent text, needs 4.5:1 on the light sky), `accentOnDark`, `button` (needs 4.5:1 with white), `font`, `displayFont`, `logo` (a local file in `assets/`, shown on cover steps).
- **world**: `guide` (`rover`, `sub`, `none`), `landmark` (`orrery`, `jelly`, `beacon`, `none`), `air` (`clouds bubbles stars fish birds`), `flora` (`trees pines crystals coral kelp`), `terrain {top, side, deep, pits}`, `path {color, mark, width, ticks, visible}`, `skies` (overrides for `light warm dark dawn`), `fog`, `guideScale`, `landmarkY`, `landmarkScale`. `guide` and `landmark` also take a function `(colors, kit) => ({ group, update })`; use that to build a client's own mascot, with their permission.
- **stations**: `key: { r: 15, objects: [...] }`. The order sets the route. Positions are automatic. One station may be a roadmap: `{ road: { id, word, platforms: [{ icon, label }] } }`, with icons `gears bulb heart steps house shield flag people`.
- **text**: interface words, for other languages (`data notes sync next prev noSource presenting following noSync`).

**Beats** (one per click):

| Field | Meaning |
|---|---|
| `at`, `ch` | station key, chapter index |
| `h`, `big`, `p`, `f`, `list`, `tag` | headline, hero number `{pre, n or text, unit}`, sentence, caveat, up to 6 `[title, text]`, small status tag |
| `set` | target values: `{ id: value }` or `{ id: [value, seconds, delay] }`; sub-channels are `'id.name'` |
| `view` or `cam` + `look` | `hero front left right high tall wide low close under center aerial`, or local coordinates (+z faces the audience) |
| `step` | roadmap platform index, instead of a view |
| `guide` | where the guide stands, 0 (left) to 1 (right) |
| `sky` | `light warm dark dawn` |
| `labels` | `'id'` for all labels, `'id:key'` for some; for blocks `'id:2'` is formation 2 |
| `layout` | `center` (caption on top) or `wide` (long lists) |
| `ui` | `choices: [{label, set, series, keep, big, p}]`, `slider {label,min,max,step,value,show}`, `calc(value, choice) => ({big, p})` |
| `notes`, `src` | speaker notes and sources, as HTML |

Values carry forward until changed. Each beat is a full target state, so back, jumps and fast clicking always land in the same place. Never animate from "whatever happened before".

## 3. Data as objects

| The number is | Use | Channel |
|---|---|---|
| a total people should feel | `blocks`: exact count, re-forms from swirl to towers to sculpture | formation index |
| parts of that total | `blocks` with `parts`: the same blocks sort into `stack`s | next index |
| a saving, a before and after | `blocks`: a `wall` that breaks apart and spells the result | next index |
| an estimate | `blocks` with `cloud`: it never settles, on purpose; add a "cautious" choice with `keep` | next index |
| people, some of whom did X | `crowd {n, lit}`: X light up in a dark scene | 0 to 1 |
| growth over a few periods | `tubes {labels, series, people}`: several series let the presenter switch metric | 0 to 1 |
| progress of several groups over time | `risers {items: [{name, values}]}`: height is the value | 0 to 1, `.step` = period |
| many of X, few of Y | `tiles {n, marks}`: a floor flips, then a few marks stand up | 0 to 1, `.marks` |
| shares or hours by kind | `columns {items, shape: bar, crystal, pencil}`: true to scale from zero | 0 to 1 |
| a choice between directions | `portals {items: [{title, text}]}` | 0 to 1 |
| hidden work | `gears {labels}` under the island, seen with `view: 'under'` | 0 to 1 |
| a product or document | `screen {draw(ctx, w, h, colors)}` | none |
| open questions | `asks {n}` with `asks: true` on the beat | 1 show, 2 leave |
| an ending | `confetti` | 0 to 1 |
| anything else | `custom {build(kit, colors, ctx) => ({ group, update(get, t, dt), anchors })}` | your own |

Formations for `blocks`: `swirl away stack wall text cloud grid ring voxels custom`. `voxels` takes `shape(x, y, z)` returning 0 or a colour index, which is how you build a sculpture of something the client makes. The first formation needs `color`; later ones keep each block's colour unless you set it.

**Honesty rules**
- One block is one unit, and the part counts must add up to `n`. The build fails otherwise. For large totals say the scale on screen: "one block is 100 orders".
- Heights and lengths start at zero and share one scale. Do not enlarge a small value to make it visible; label it.
- Two counts with different definitions are not a percentage. Say "separate counts".
- Estimates look different from measurements (floating, not solid) and say so in `f`.
- Proposals say "draft". Judgements say they are judgements. Put the source in `src` for every step that shows a number.

## 4. Camera

- **Rhythm:** arrive, change, explain. At a new station, let the camera land and then start the object (delay about 1.2 s). At the same station, start it at once.
- Stay two to three steps at a station, then travel. Pull back to `aerial` once, two thirds of the way in, so people see the whole journey.
- Change the light with the argument: light for evidence, warm for gains, dark for a problem or a decision, dawn for what comes next.
- Use each view for a reason: `high` for floors and crowds, `tall` for columns, `low` for awe, `under` for hidden work.
- The caption owns the left 40% on a wide screen and the lower half on a phone. The engine shifts the subject out of the way; do not centre it by hand.
- Do not add steps of pure spectacle. Every flight needs a claim at the end of it.

## 5. Text

- Text is HTML above the canvas, never a texture. It stays sharp and readable by assistive technology.
- 48 words on screen at most (95 on `wide` lists). The builder counts them. The presenter carries the rest in `notes`.
- Put `<br>` in long headlines where the phrase breaks, above all in Chinese and Japanese.
- Avoid the big number and the same number in the headline. Say it once.

## 6. Lessons from real fix rounds

Look for these in the images. Most of them pass an automatic test.

1. **The guide covers the data.** Move `guide` or make it smaller. Front left, between caption and subject, usually works.
2. **The guide has the same colour as the data behind it.** Change one of them.
3. **Labels sit on busy background.** Move the camera or shorten the label. The verifier catches overlaps between labels, not contrast with scenery.
4. **Tone mapping dulls brand colours.** It is off. If ground turns white or yellow-green, lower `si`, `hi` or `ei` in the sky instead.
5. **Glow over a lit crowd burns out.** Use a deeper glow colour.
6. **A large word in the background is cropped.** Keep `word` under eight letters.
7. **Too little happens in the last scene.** Bring back the first object, in its best shape.
8. **"What if it is only half?" must stay honest.** `keep` thins blocks evenly; it does not cut the shape in half.
9. **Phone landscape breaks first.** Small height, controls, long lists. Check 844x390.
10. **Slow graphics.** The engine lowers resolution, then shadows. Keep one or two large `blocks` objects per deck, and under about 1,500 blocks each.
11. **Stale stills.** They are the only thing people see without WebGL. Render them again after every visual change.
12. **Tests that hard-code the number of steps** break on the next edit. Derive it.

## 7. Done means

- `build-3d` has no errors, and you have read every warning.
- `verify-3d` prints ALL PASS: real WebGL, forward and back identical, fast keys, touch, six screen sizes, stills, context loss, no network.
- You opened every `desk-*.png`, every `phone-*.png` and at least five `mid-*.png`. A passing test does not show whether the picture is good.
- Every number was checked against the source again, in the finished deck.
- You said what you did not test. Headless Chrome is not a projector, Safari, or an old laptop.

Offer a 2D deck instead when the audience mostly reads the file alone, needs PDF or PPTX, has very old hardware, or the content is dense tables. 3D has no PDF export; the `stills` are plain images of the scenes without captions.
