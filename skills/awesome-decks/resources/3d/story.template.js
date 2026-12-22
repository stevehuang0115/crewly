/* The only file you edit. It is code: do not paste raw markup from source documents.
   Story first: decide the world, then what each number becomes.
   Full field reference: references/world-3d.md. A 22-step example: examples/reef/story.js.
   Placeholder content below: replace all of it, including the numbers. */
(function () {
  const C = {
    primary: '#2F7DD1',
    primaryAlt: '#1F5FA8',
    pale: '#BBD9F5',
    paper: '#FFFFFF',
    c1: '#33A89A',
    c2: '#7DB954',
    c3: '#E2574C',
    c4: '#FFC24A',
    ink: '#2C3E50',
    wood: '#B98554',
    dim: '#7C6A5E',
    glow: '#FFB25A',
  };

  window.STORY = {
    title: 'Replace this title',
    lang: 'en',
    chapters: ['Now', 'Next'],
    brand: { colors: C, accentText: '#1F5FA8', button: '#1F5FA8' /* , logo: 'assets/logo.png', font: '…' */ },
    world: {
      guide: 'rover',
      landmark: 'orrery',
      air: ['clouds', 'birds'],
      flora: 'trees',
      terrain: { top: '#CDE3A6', side: '#B99468', deep: '#8A6A4C' },
    },
    stations: {
      start: {
        objects: [
          {
            id: 'units',
            type: 'blocks',
            n: 300,
            size: 0.85,
            formations: [
              { type: 'swirl', color: [C.primary, C.c4, C.pale] },
              {
                parts: [
                  {
                    n: 180,
                    type: 'stack',
                    w: 5,
                    d: 5,
                    at: [-4, 0, 0],
                    color: [C.primary, C.primaryAlt],
                    label: '<b>180</b>group A',
                    cls: 'hi',
                  },
                  { n: 120, type: 'stack', w: 5, d: 5, at: [4, 0, 0], color: C.c4, label: '<b>120</b>group B' },
                ],
              },
            ],
          },
        ],
      },
      trend: { objects: [{ id: 'trend', type: 'tubes', labels: ['Q1', 'Q2', 'Q3'], series: [12, 19, 31] }] },
      next: { road: { id: 'road', word: 'NEXT', platforms: [{ icon: 'bulb' }, { icon: 'flag' }] } },
    },
    beats: [
      { at: 'start', cover: true, h: 'Say the one thing<br>they should remember', p: 'Audience, date', notes: 'Opening line.' },
      {
        at: 'start',
        ch: 0,
        view: 'left',
        set: { units: [1, 2.8, 0.3] },
        labels: 'units:1',
        h: 'A claim, not a topic',
        big: { n: 300, unit: 'units' },
        p: 'One block is one unit.',
        notes: 'What you say while the blocks sort themselves.',
        src: 'Placeholder. Name the source, the date and the caveats.',
      },
      {
        at: 'trend',
        ch: 0,
        set: { trend: [1, 2.2, 1.4] },
        labels: 'trend',
        h: 'It is growing, and here is the proof',
        p: 'What the tubes measure',
        notes: 'Point at the last tube.',
        src: 'Placeholder.',
      },
      {
        at: 'next',
        ch: 1,
        sky: 'dawn',
        set: { 'road.word': [1, 2.4, 1.2] },
        h: 'The path ahead is not built yet',
        p: 'Two proposals',
        notes: 'The track stops here.',
      },
      {
        at: 'next',
        step: 0,
        ch: 1,
        sky: 'dawn',
        set: { road: [1, 1.7] },
        h: 'First, a small test',
        p: 'Who, by when',
        notes: 'Name the owner.',
      },
      {
        at: 'next',
        step: 1,
        ch: 1,
        sky: 'dawn',
        set: { road: [2, 1.7] },
        h: 'Then decide together',
        p: 'What a yes looks like',
        notes: 'Ask for the decision.',
      },
    ],
  };
})();
