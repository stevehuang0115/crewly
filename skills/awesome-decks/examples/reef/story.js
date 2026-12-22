/* Example: "Halden Reef", an invented coral-restoration project. Every name and number here is fictional. */
(function () {
  const C = {
    primary: '#FF6F61',
    primaryAlt: '#D9483B',
    pale: '#FFC2AE',
    paper: '#FFFDF7',
    c1: '#18A5B8',
    c2: '#4CB58A',
    c3: '#8B6FE0',
    c4: '#FFC94F',
    ink: '#0F3B4C',
    wood: '#D8B98C',
    dim: '#37718A',
    glow: '#FFC46B',
  };
  const table = (rows) =>
    '<table>' + rows.map((r, i) => '<tr>' + r.map((c) => (i ? `<td>${c}</td>` : `<th>${c}</th>`)).join('') + '</tr>').join('') + '</table>';
  // A fish made of blocks: 1 body, 2 stripe, 3 eye
  const fish = (x, y, z) => {
    const b = ((x - 1.5) / 7.5) ** 2 + ((y - 6.5) / 5.2) ** 2 + (z / 2.7) ** 2 <= 1,
      tail = x < -5 && x >= -11 && Math.abs(y - 6.5) <= (-x - 4.2) * 0.85 && Math.abs(z) <= 1,
      fin = y > 10 && y < 14 && Math.abs(x + (y - 11) * 1.1) < 3.2 && z === 0;
    if (b) return x === 6 && y === 8 && Math.abs(z) >= 1 ? 3 : x === 3 || x === -1 ? 2 : 1;
    return tail || fin ? 2 : 0;
  };
  const sites = [
    ['North wall', 58, 71, 82],
    ['Lagoon', 64, 66, 69],
    ['Channel', 41, 63, 78],
    ['Shelf', 72, 74, 77],
    ['South gate', 35, 44, 46],
    ['Garden', 69, 80, 88],
    ['Outer ridge', 52, 49, 38],
  ];
  const work = [
    ['Diving', 210],
    ['Boat trips', 124],
    ['Nursery care', 96],
    ['Surveys', 71],
    ['Reports', 38],
    ['Training', 27],
  ];
  const quarters = ['Q1', 'Q2', 'Q3', 'Q4'];

  window.STORY = {
    title: 'Halden Reef: the first year back',
    lang: 'en',
    chapters: ['Planting', 'Life returns', 'The gap', 'Next year'],
    brand: { colors: C, accent: '#E2574A', accentText: '#B23A2E', accentOnDark: '#FFD479', button: '#C2473A' },
    world: {
      guide: 'sub',
      landmark: 'jelly',
      landmarkY: 34,
      air: ['bubbles', 'fish'],
      flora: ['coral', 'kelp'],
      bounce: '#9FE3E0',
      sunDisc: false,
      fog: 0.92,
      terrain: { top: '#F6E7C6', side: '#C9A27C', deep: '#6E6A7E', pits: 34 },
      path: { color: '#2F8FB0', mark: '#E8FBFF', width: 1.3 },
      skies: {
        light: { top: '#D8F7F4', mid: '#8FDCE2', bot: '#2E8FB0', fog: '#86D3DC', sun: '#FFF7E0', si: 1.7, hi: 0.85, halo: '214,245,244' },
        warm: { top: '#FFF0CF', mid: '#BFE6DA', bot: '#3C9DB0', fog: '#B4DFD6', sun: '#FFE6B8', si: 1.75, hi: 0.8, halo: '232,247,236' },
        dark: { top: '#0E4A63', mid: '#0B3A55', bot: '#06202F', fog: '#0B3950', sun: '#A8E6FF', si: 0.85, hi: 0.5, halo: '6,38,56' },
        dawn: { top: '#FFE7C2', mid: '#FFD3BE', bot: '#5DA9BC', fog: '#F3D3C3', sun: '#FFE3B8', si: 1.75, hi: 0.8, halo: '255,238,222' },
      },
    },
    stations: {
      nursery: {
        objects: [
          {
            id: 'frag',
            type: 'blocks',
            n: 640,
            size: 0.8,
            arc: 5,
            formations: [
              { type: 'swirl', color: [C.primary, C.c4, C.pale, C.primaryAlt] },
              { type: 'voxels', shape: fish, colors: ['#F2DDB6', C.primary, C.paper, C.ink] },
              {
                parts: [
                  {
                    n: 290,
                    type: 'stack',
                    w: 5,
                    d: 5,
                    at: [-6, 0, 0],
                    color: [C.primary, C.primaryAlt],
                    label: '<b>290</b>branching',
                    cls: 'hi',
                  },
                  { n: 210, type: 'stack', w: 5, d: 5, at: [0, 0, 0], color: C.c4, label: '<b>210</b>table' },
                  { n: 140, type: 'stack', w: 5, d: 5, at: [6, 0, 0], color: C.pale, label: '<b>140</b>boulder' },
                ],
              },
            ],
          },
        ],
      },
      harbour: {
        objects: [
          { id: 'crew', type: 'crowd', n: 148, lit: 96, color: '#1D6180', litColor: '#FFC85A' },
          {
            id: 'log',
            type: 'screen',
            at: [0, 0.3, -7.6],
            draw(x, w, h) {
              x.fillStyle = '#F4FCFB';
              x.fillRect(0, 0, w, h);
              x.fillStyle = C.c1;
              x.fillRect(0, 0, w, h * 0.15);
              x.fillStyle = '#fff';
              x.fillRect(40, h * 0.055, 260, 34);
              for (let i = 0; i < 6; i++) {
                x.fillStyle = [C.primary, C.c4, C.c2][i % 3];
                x.beginPath();
                x.arc(80, h * 0.26 + i * h * 0.115, 30, 0, 7);
                x.fill();
                x.fillStyle = '#CFE6E8';
                x.fillRect(140, h * 0.245 + i * h * 0.115, 420 - (i % 3) * 90, 24);
              }
            },
          },
        ],
      },
      lab: {
        objects: [
          {
            id: 'fish',
            type: 'tubes',
            labels: quarters,
            focus: 3,
            series: [
              [210, 340, 520, 610],
              [18, 23, 31, 34],
              [9, 9, 12, 15],
            ],
            colors: ['#BFEDE6', '#74D3C8', C.c2, C.primary],
          },
        ],
      },
      sites: {
        objects: [
          {
            id: 'alive',
            type: 'risers',
            shape: 'bubble',
            items: sites.map(([name, ...values], i) => ({
              name,
              values,
              big: i === 2 || i === 6,
              color: i === 6 ? C.c3 : i === 2 ? C.primary : C.c4,
              color2: '#DFF9FF',
            })),
          },
        ],
      },
      yard: {
        objects: [
          {
            id: 'hours',
            type: 'blocks',
            n: 420,
            size: 0.86,
            arc: 9,
            spin: 3,
            formations: [
              { type: 'wall', w: 21, color: ['#5E8FA3', '#6B9DB0', '#517F93'], at: [0, 0, 0.5] },
              {
                parts: [
                  { n: 250, type: 'text', text: '250', width: 16, at: [0, 3.8, 0], color: [C.primary, C.primaryAlt] },
                  {
                    n: 170,
                    type: 'stack',
                    w: 17,
                    d: 5,
                    at: [0, 0, 4.4],
                    color: '#DCEBEE',
                    label: '<b>170</b>actually used',
                    labelAt: [6.4, 2.6, 5.4],
                    keep: false,
                  },
                ],
              },
              {
                parts: [
                  { n: 250, type: 'cloud', r: 4.6, color: [C.primary, C.primaryAlt] },
                  { n: 170, type: 'stack', w: 6, d: 6, at: [10, 0, -4], color: '#DCEBEE', keep: false },
                ],
              },
            ],
          },
        ],
      },
      station: {
        objects: [
          {
            id: 'alerts',
            type: 'tiles',
            n: 800,
            marks: 36,
            cols: 40,
            color0: '#E9F6F4',
            color: ['#6CC5CF', '#8AD6DA'],
            markColor: '#FFC94F',
          },
        ],
      },
      deck: {
        objects: [
          { id: 'work', type: 'columns', shape: 'crystal', items: work.map(([name, value]) => ({ name, value, label: `${value} h` })) },
        ],
      },
      gates: {
        objects: [
          {
            id: 'bets',
            type: 'portals',
            items: [
              { title: 'Grow', text: 'More fragments,<br>more sites', color: C.primary },
              { title: 'Protect', text: 'Keep anchors and heat<br>off what we have', color: C.c1 },
            ],
          },
        ],
      },
      plan: {
        road: { id: 'plan', word: 'YEAR 2', platforms: [{ icon: 'shield' }, { icon: 'steps' }, { icon: 'people' }, { icon: 'flag' }] },
      },
      horizon: {
        objects: [
          { id: 'open', type: 'asks', n: 5 },
          { id: 'cheer', type: 'confetti' },
          {
            id: 'home',
            type: 'blocks',
            n: 640,
            size: 0.8,
            arc: 6,
            formations: [
              { type: 'away', y: -46, color: C.primary },
              { type: 'voxels', shape: fish, colors: ['#F2DDB6', C.primary, C.paper, C.ink] },
            ],
          },
        ],
      },
    },
    beats: [
      {
        at: 'nursery',
        cover: true,
        sky: 'light',
        h: 'The reef<br>came back',
        p: 'Halden Reef restoration, year one',
        f: 'Fictional example. All names and numbers are invented.',
        notes:
          'Welcome aboard. No slides today: we follow the little submarine through one year on the reef. Every loose block out there is one coral fragment.',
      },
      {
        at: 'nursery',
        ch: 0,
        view: 'right',
        guide: 0.22,
        set: { frag: [1, 3.2, 0.4] },
        h: 'We planted a reef, piece by piece',
        big: { n: 640, unit: 'fragments' },
        p: 'One block is one fragment.',
        notes: '640 fragments went into the water this year. Each block is one of them.',
        src: 'Planting log, 12 months: 640 fragments (invented).',
      },
      {
        at: 'nursery',
        ch: 0,
        view: 'left',
        set: { frag: [2, 2.6] },
        labels: 'frag:2',
        h: 'Nearly half are fast-growing branchers',
        p: 'They give fish shelter first.',
        notes: 'Same 640 blocks, sorted by growth form. Branching coral grows fastest, so it leads.',
        src: '640 = 290 branching + 210 table + 140 boulder.',
      },
      {
        at: 'harbour',
        ch: 0,
        view: 'high',
        sky: 'dark',
        set: { crew: [1, 2.6, 1.5] },
        h: 'The volunteers who came back lit the way',
        big: { n: 96, unit: 'of 148' },
        p: 'returned for a second dive.',
        f: 'Each figure is one volunteer.',
        notes:
          'It gets dark down here. 148 people signed up. The ones glowing, 96, came back at least once more. That is about 65 percent.',
        src: '148 registered volunteers, 96 with two or more dives (65%).',
      },
      {
        at: 'lab',
        ch: 1,
        sky: 'light',
        set: { fish: [1, 2.4, 1.5] },
        labels: 'fish',
        h: 'Life returned faster than the coral grew',
        big: { text: '2.9×', unit: '' },
        p: 'fish counted per survey, Q1 to Q4',
        f: 'Same transects, same divers. Q4 had one survey fewer.',
        ui: {
          choices: [
            { label: 'Fish', series: { fish: 0 }, big: { text: '2.9×' }, p: 'fish counted per survey, Q1 to Q4' },
            { label: 'Species', series: { fish: 1 }, big: { text: '+16' }, p: 'species seen, 18 in Q1 to 34 in Q4' },
            { label: 'Coral cover %', series: { fish: 2 }, big: { text: '15%' }, p: 'coral cover in Q4, up from 9% in Q1' },
          ],
        },
        notes:
          'Fish per survey went from 210 to 610. Switch the metric with the buttons: species, then coral cover, which moves far more slowly.',
        src: table([
          ['', ...quarters],
          ['Fish', 210, 340, 520, 610],
          ['Species', 18, 23, 31, 34],
          ['Cover %', 9, 9, 12, 15],
        ]),
      },
      {
        at: 'sites',
        ch: 1,
        view: 'wide',
        sky: 'light',
        set: { alive: [1, 2, 1], 'alive.step': 0 },
        labels: 'alive',
        h: 'In spring, survival was a lottery',
        p: 'The higher the bubble, the more coral is alive.',
        f: 'Percent of planted fragments alive, by site.',
        notes: 'Seven sites. Height is survival. In spring the channel was at 41 percent.',
        src: 'Survival survey, spring.' + table([['Site', 'Spring', 'Summer', 'Autumn'], ...sites]),
      },
      {
        at: 'sites',
        ch: 1,
        view: 'wide',
        sky: 'light',
        set: { 'alive.step': [2, 2.8, 0.2] },
        labels: 'alive',
        h: 'By autumn, one site had doubled and one was sinking',
        big: { text: '41 → 78', unit: '%' },
        p: 'Channel. The outer ridge fell from 52% to 38%.',
        f: 'The ridge has no mooring buoys.',
        ui: {
          start: 2,
          choices: [
            { label: 'Spring', set: { 'alive.step': 0 } },
            { label: 'Summer', set: { 'alive.step': 1 } },
            { label: 'Autumn', set: { 'alive.step': 2 } },
          ],
        },
        notes:
          'Pause and let them rise. The channel nearly doubled. Then point at the purple one, the outer ridge: it is sinking, and we think anchors are why.',
        src:
          table([['Site', 'Spring', 'Summer', 'Autumn'], ...sites]) +
          '<p>The link to anchoring is a field observation, not a tested cause.</p>',
      },
      {
        at: 'yard',
        ch: 1,
        sky: 'warm',
        h: 'At last year’s pace, this was the wall',
        big: { n: 420, unit: 'diver hours' },
        p: 'One brick is one hour underwater.',
        f: '<em>Estimate, not a measurement.</em>',
        notes: 'Planting this many fragments with the old method would have taken about 420 hours. That is an estimate.',
        src: 'Old method: 0.66 h per fragment × 640 ≈ 420 h. The rate is an estimate from the pilot.',
      },
      {
        at: 'yard',
        ch: 1,
        view: 'left',
        sky: 'warm',
        guide: 0.1,
        set: { hours: [1, 3.2, 0.1] },
        labels: 'hours:1',
        h: 'The new frames broke it down',
        p: 'About 250 hours saved. 170 were still needed.',
        f: '<em>Saved hours are an estimate; used hours are logged.</em>',
        notes: 'Click, and let the wall come apart. The bricks that fly up spell what they are: 250 hours we did not have to dive.',
        src: '420 (estimate) − 170 (dive log) = 250 h.',
      },
      {
        at: 'yard',
        ch: 1,
        sky: 'warm',
        guide: 0.4,
        set: { hours: [2, 2.6] },
        h: 'It breathes, because it is an estimate',
        big: { n: 250, unit: 'hours', pre: 'about' },
        p: 'At $60 per dive hour, about <strong>$15,000</strong>',
        f: 'If the old pace was only 0.5 h per fragment, 150 hours remain.',
        ui: {
          slider: { label: 'Cost per hour', min: 40, max: 100, step: 10, value: 60, show: (v) => `$${v}` },
          choices: [{ label: 'Estimate' }, { label: 'Cautious', keep: { hours: 0.6 } }],
          calc: (v, c) => {
            const h = c ? 150 : 250;
            return {
              big: { n: h, unit: 'hours', pre: 'about' },
              p: `At $${v} per dive hour, about <strong>$${(h * v).toLocaleString('en')}</strong>`,
            };
          },
        },
        notes: 'The cloud never settles, on purpose. Try the cautious case: 40 percent of the saving disappears, and it is still worth it.',
        src: 'Cautious case: 0.5 h × 640 = 320 h; 320 − 170 = 150 h. Dive-hour cost is an assumption.',
      },
      {
        at: 'station',
        ch: 2,
        view: 'high',
        sky: 'light',
        set: { alerts: [1, 3, 1.3] },
        h: 'The sensors never stop talking',
        big: { n: 800, unit: 'alerts' },
        p: 'in one season. One tile is one alert.',
        notes: 'Now the uncomfortable part. Our sensors raised 800 alerts in one season.',
        src: 'Sensor log, one season: 800 heat and motion alerts.',
      },
      {
        at: 'station',
        ch: 2,
        cam: [2, 9, 29],
        look: [2.4, 1.4, 0],
        sky: 'dark',
        guide: 0.24,
        set: { 'alerts.marks': [1, 1.8, 0.5] },
        h: 'We acted on almost none of them',
        big: { n: 36, unit: 'responses' },
        p: 'The rest were seen, or not seen at all.',
        f: 'Each standing mark is one logged response.',
        notes: 'Click, and the lights go down. 36 responses. The data was there; nobody owned it.',
        src: '36 logged responses against 800 alerts. Separate counts: one response may cover several alerts.',
      },
      {
        at: 'deck',
        ch: 2,
        view: 'tall',
        sky: 'light',
        set: { work: [1, 2.2, 1.3] },
        labels: 'work',
        h: 'Diving takes the time, reading takes none',
        p: 'Monthly hours by kind of work.',
        f: '“Reading alerts” is missing because nobody logs it.',
        notes: 'Longer crystal, more hours. Look for the alert desk. It is not there.',
        src: table([['Work', 'Hours / month'], ...work]),
      },
      {
        at: 'deck',
        ch: 2,
        view: 'aerial',
        sky: 'warm',
        h: 'Seen from above, it is one system',
        p: 'Planting, people, survival and sensors depend on each other.',
        notes: 'Rise up and look back at the way we came. None of these islands works alone.',
        src: 'Summary view; no new data.',
      },
      {
        at: 'gates',
        ch: 3,
        layout: 'center',
        sky: 'dark',
        set: { bets: [1, 2.2, 1.3] },
        labels: 'bets',
        h: 'Year two is a choice between two doors',
        p: 'We can afford to open one of them fully.',
        notes: 'This is a judgement, not a finding. Stop here and let the room talk.',
        src: 'Project judgement, not a statistic.',
      },
      {
        at: 'plan',
        ch: 3,
        sky: 'dawn',
        set: { 'plan.word': [1, 2.6, 1.2] },
        h: 'The path ahead is not built yet',
        p: 'A proposal in four parts.',
        f: '<em>Draft. Nothing here is funded.</em>',
        notes: 'The track stops here. We lay the next pieces together.',
        src: 'Draft plan, unfunded.',
      },
      {
        at: 'plan',
        step: 0,
        ch: 3,
        sky: 'dawn',
        set: { plan: [1, 1.7] },
        tag: 'Draft proposal',
        h: 'First, protect the outer ridge',
        p: 'Mooring buoys, so no anchor lands on coral.',
        notes: 'Buoys first. It is the cheapest piece and the ridge cannot wait.',
      },
      {
        at: 'plan',
        step: 1,
        ch: 3,
        sky: 'dawn',
        set: { plan: [2, 1.7] },
        tag: 'Draft proposal',
        h: 'Then grow the nursery in stages',
        p: 'Expand only where survival holds for two surveys.',
        notes: 'Stages, with a gate between them.',
      },
      {
        at: 'plan',
        step: 2,
        ch: 3,
        sky: 'dawn',
        set: { plan: [3, 1.7] },
        tag: 'Draft proposal',
        h: 'Give every alert an owner',
        p: 'A weekly desk run by returning volunteers.',
        notes: 'The people who came back are the ones who should read the sensors.',
      },
      {
        at: 'plan',
        step: 3,
        ch: 3,
        sky: 'dawn',
        set: { plan: [4, 1.7] },
        tag: 'Draft proposal',
        h: 'Only then, plant a second reef',
        p: 'Site and date stay open until the ridge recovers.',
        notes: 'The flag goes in last.',
      },
      {
        at: 'horizon',
        ch: 3,
        layout: 'wide',
        sky: 'dawn',
        asks: true,
        set: { open: [1, 2, 1] },
        h: 'Five questions we cannot answer alone',
        list: [
          ['The ridge', 'Is it anchors, or heat?'],
          ['The pace', 'How many fragments can the nursery carry?'],
          ['The desk', 'Who reads alerts in winter?'],
          ['The money', 'Which part would a sponsor fund first?'],
          ['The finish', 'When do we call a reef restored?'],
        ],
        notes: 'Take these one at a time. Click a question and its mark jumps.',
      },
      {
        at: 'horizon',
        ch: 3,
        view: 'right',
        sky: 'dawn',
        set: { open: [2, 1.4], home: [1, 3, 0.3], cheer: [1, 2.4, 1.2] },
        h: 'Three things start on Monday',
        list: [
          ['Order the buoys', 'For the outer ridge'],
          ['Name an alert owner', 'One person, one hour a week'],
          ['Set the survival gate', 'Two surveys before we expand'],
        ],
        notes: 'Three small starts. Thank you, and come diving.',
      },
    ],
  };
})();
