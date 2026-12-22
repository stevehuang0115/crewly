/* Awesome Decks 3D: engine. Reads window.STORY, builds one continuous world and steps through it.
   Every beat is a complete target state, so next / back / jump / rapid keys always end in the same place. */
(function () {
  'use strict';
  const W3D = window.W3D || {},
    STORY = window.STORY,
    $ = (s) => document.querySelector(s),
    body = document.body,
    q = new URLSearchParams(location.search);
  const RM = matchMedia('(prefers-reduced-motion: reduce)').matches,
    cl = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x)),
    ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
    mixN = (a, b, t) => a + (b - a) * t;
  const B = STORY.beats,
    CH = STORY.chapters || [],
    T9 = {
      data: 'Sources',
      notes: 'Notes',
      sync: 'Present',
      noSource: 'No new data in this step.',
      presenting: 'Presenting',
      following: 'Following the presenter',
      noSync: 'Sync needs the hosted app',
      next: 'Next',
      prev: 'Back',
      ...(STORY.text || {}),
    };
  const COL = {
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
    ...((STORY.brand || {}).colors || {}),
  };
  /** Four moods. `halo` is the soft light behind text; `dark` switches the ink to light. Override any of them in STORY.world.skies. */
  const SKY = {
    light: {
      top: '#8FD0F2',
      mid: '#FFF6E8',
      bot: '#FFE5BD',
      fog: '#FFF3E0',
      sun: '#FFF1D6',
      si: 1.72,
      hi: 0.78,
      ei: 0.32,
      dark: 0,
      halo: '255,248,236',
      cloud: '#ffffff',
    },
    warm: {
      top: '#F9B25E',
      mid: '#FFE9C4',
      bot: '#FFC98A',
      fog: '#FFE0B4',
      sun: '#FFE0AE',
      si: 1.8,
      hi: 0.7,
      ei: 0.3,
      dark: 0,
      halo: '255,240,214',
      cloud: '#fff4e4',
    },
    dark: {
      top: '#14233F',
      mid: '#36507E',
      bot: '#6B7FA8',
      fog: '#33496F',
      sun: '#C9D9FF',
      si: 0.9,
      hi: 0.5,
      ei: 0.2,
      dark: 1,
      halo: '20,33,60',
      cloud: '#5A6F98',
    },
    dawn: {
      top: '#7CC6EE',
      mid: '#FFEBD8',
      bot: '#FFC59A',
      fog: '#FFE8D2',
      sun: '#FFE9C2',
      si: 1.75,
      hi: 0.75,
      ei: 0.32,
      dark: 0,
      halo: '255,243,230',
      cloud: '#ffffff',
    },
  };
  for (const k in (STORY.world || {}).skies || {}) SKY[k] = { ...(SKY[k] || SKY.light), ...STORY.world.skies[k] };
  let W = null,
    i = 0;
  const cv = $('#gl');

  /* ================= World ================= */
  function build() {
    const K = W3D.kit,
      THREE = K.THREE,
      { v3, mat, mesh, rng, merge } = K,
      OPT = STORY.world || {},
      HUB = v3(0, 0, 0),
      UP = v3(0, 1, 0),
      o3 = new THREE.Object3D();
    const R = new THREE.WebGLRenderer({ canvas: cv, antialias: true, powerPreference: 'high-performance' });
    R.toneMapping = THREE.NoToneMapping;
    R.shadowMap.enabled = true;
    R.shadowMap.type = THREE.PCFShadowMap;
    const scene = new THREE.Scene(),
      cam = new THREE.PerspectiveCamera(38, 1, 0.5, 1100);
    scene.fog = new THREE.Fog('#fff', 60, 230);
    scene.environment = new THREE.PMREMGenerator(R).fromScene(new THREE.RoomEnvironment(), 0.04).texture;
    const hemi = new THREE.HemisphereLight('#ffffff', OPT.bounce || COL.pale, 1),
      sun = new THREE.DirectionalLight('#fff', 2);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.06;
    sun.shadow.radius = 5;
    Object.assign(sun.shadow.camera, { left: -27, right: 27, top: 27, bottom: -27, near: 1, far: 110 });
    scene.add(hemi, sun, sun.target);
    const su = {
      top: { value: new THREE.Color() },
      mid: { value: new THREE.Color() },
      bot: { value: new THREE.Color() },
      sc: { value: new THREE.Color(OPT.sunDisc || '#FFF6DC') },
      sd: { value: v3(1, 0.12, -0.25).normalize() },
      sg: { value: 0 },
    };
    const sky = new THREE.Mesh(
      new THREE.SphereGeometry(800, 32, 20),
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        depthWrite: false,
        fog: false,
        uniforms: su,
        vertexShader: 'varying vec3 d;void main(){d=normalize(position);gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
        fragmentShader:
          'varying vec3 d;uniform vec3 top,mid,bot,sc,sd;uniform float sg;void main(){vec3 n=normalize(d);float h=n.y;vec3 c=h>0.?mix(mid,top,pow(clamp(h*1.25,0.,1.),.72)):mix(mid,bot,pow(clamp(-h*2.2,0.,1.),.7));float s=max(dot(n,sd),0.);c=mix(c,sc,sg*(pow(s,7.)*.5+smoothstep(.9945,.9955,s)*.8));gl_FragColor=vec4(c,1.);\n#include <colorspace_fragment>\n}',
      }),
    );
    scene.add(sky);

    // Stations sit on a rising ring around the landmark. Local +z faces outward (to the camera), so other islands form the background.
    const ST = {},
      G = {},
      keys = Object.keys(STORY.stations),
      wid = (k) => {
        const s = STORY.stations[k];
        return s.road ? s.road.platforms.length * 10.5 + 26 : (s.r || 15) * 2 + 20;
      },
      tot = keys.reduce((a, k) => a + wid(k), 0),
      arc = Math.min(5.5, tot / 62),
      RAD = Math.max(62, tot / arc);
    let ang = 0.55,
      y = 0;
    keys.forEach((k, n) => {
      const s = STORY.stations[k],
        half = wid(k) / RAD / 2;
      ang += n ? half : 0;
      const g = new THREE.Group();
      g.position.set(Math.sin(ang) * RAD, y, Math.cos(ang) * RAD);
      if (s.pos) g.position.set(...s.pos);
      const th = Math.atan2(g.position.x - HUB.x, g.position.z - HUB.z);
      g.rotation.y = th;
      ST[k] = { ...s, k, n, r: s.road ? 0 : s.r || 15, th, y: g.position.y };
      G[k] = g;
      scene.add(g);
      y += s.road ? s.road.platforms.length * 2.6 + 2 : 5;
      ang += half;
    });
    const terrain = { top: '#EFE3C8', side: '#CDA878', deep: '#8F6A48', pits: 30, ...(OPT.terrain || {}) };
    keys.forEach((k) => {
      const s = ST[k];
      if (s.r) G[k].add(K.island(s.r, s.r * 0.82, s.n * 3.7 + 2, terrain, terrain.pits));
    });
    scene.updateMatrixWorld(true);
    const w = (k, x, yy, z) => v3(x, yy, z).applyAxisAngle(UP, ST[k].th).add(G[k].position),
      roadK = keys.find((k) => ST[k].road),
      RN = roadK ? ST[roadK].road.platforms.length : 0,
      plat = (k) => [(k - (RN - 1) / 2) * 10.5, 2.6 * k, 2.6 * k];

    // The path: one ribbon through every station
    const pts = [];
    keys.forEach((k) => {
      const s = ST[k];
      s.u0 = pts.length;
      if (s.road) {
        const a = plat(0),
          z = plat(RN - 1);
        pts.push(w(k, a[0] - 19, a[1] - 4, a[2] + 6), w(k, a[0] - 9, a[1] - 2.4, a[2] + 5));
        for (let j = 0; j < RN; j++) {
          const p = plat(j);
          pts.push(w(k, p[0], p[1] + 0.14, p[2] + 2.9));
        }
        pts.push(w(k, z[0] + 8.5, z[1] + 2.7, z[2] + 2));
      } else pts.push(w(k, -s.r * 0.74, 0.14, s.r * 0.56), w(k, 0, 0.14, s.r * 0.74), w(k, s.r * 0.74, 0.14, s.r * 0.56));
    });
    const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal'),
      N = pts.length - 1,
      decks = keys.flatMap((k) => (ST[k].road ? ST[k].road.platforms.map((_, j) => [w(k, ...plat(j)), 5.2]) : [[G[k].position, ST[k].r]])),
      // Keep the path on top of every island: the spline alone would dip into the ground near the edges
      at = (u, t) => {
        curve.getPoint(cl(u / N), t);
        for (const [p, r] of decks) {
          const d = Math.hypot(t.x - p.x, t.z - p.z) / r;
          if (d < 1.2) {
            const k = cl((1.2 - d) / 0.2),
              y = p.y + 0.2;
            if (Math.abs(t.y - y) < 4) t.y = mixN(t.y, y, k * k * (3 - 2 * k));
          }
        }
        return t;
      },
      tan = (u, t) => curve.getTangent(cl(u / N, 0.001, 0.999), t),
      P = v3(),
      T = v3(),
      S = v3(),
      SEG = 32,
      path = { color: COL.c1, mark: '#ffffff', ticks: true, width: 1.35, ...(OPT.path || {}) };
    const vtx = [],
      idx = [],
      tk = [],
      rn = N * SEG;
    let acc = 0,
      prev = null,
      nt = 0;
    for (let n = 0; n <= rn; n++) {
      const u = n / SEG,
        h = 0.16,
        b = path.width;
      at(u, P);
      tan(u, T);
      S.crossVectors(T, UP).normalize();
      for (const [a, c] of [
        [-b, 0],
        [b, 0],
        [b, 0],
        [b, -h],
        [b, -h],
        [-b, -h],
        [-b, -h],
        [-b, 0],
      ])
        vtx.push(P.x + S.x * a, P.y + c, P.z + S.z * a);
      if (n < rn)
        for (let f = 0; f < 4; f++) {
          const a = n * 8 + f * 2;
          idx.push(a, a + 1, a + 8, a + 1, a + 9, a + 8);
        }
      if (prev && path.ticks) {
        acc += P.distanceTo(prev);
        while (acc > 0.8) {
          acc -= 0.8;
          const L = nt++ % 5 === 0;
          o3.position.copy(P).addScaledVector(S, path.width - (L ? 0.47 : 0.29));
          o3.position.y += 0.015;
          o3.lookAt(o3.position.x + T.x, o3.position.y + T.y, o3.position.z + T.z);
          o3.scale.set(L ? 0.84 : 0.48, 0.03, 0.09);
          o3.updateMatrix();
          tk.push([u, o3.matrix.clone()]);
        }
      }
      prev = P.clone();
    }
    const rg = new THREE.BufferGeometry();
    rg.setAttribute('position', new THREE.Float32BufferAttribute(vtx, 3));
    rg.setIndex(idx);
    rg.computeVertexNormals();
    const ribbon = mesh(rg, mat(path.color, { roughness: 0.35, side: THREE.DoubleSide }));
    ribbon.frustumCulled = false;
    const ticks = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial({ color: path.mark }),
      Math.max(1, tk.length),
    );
    tk.forEach(([, m], n) => ticks.setMatrixAt(n, m));
    ticks.frustumCulled = false;
    ticks.count = tk.length;
    if (path.visible !== false) scene.add(ribbon, ticks);

    // Atmosphere
    const air = [].concat(OPT.air === undefined ? 'clouds' : OPT.air),
      airT = [];
    let clouds = null;
    if (air.includes('clouds')) {
      const r = rng(5),
        L = [],
        add = (x, yy, z, s) => {
          for (let n = 0; n < 5; n++)
            L.push([x + (r() - 0.5) * s * 3.4, yy + (r() - 0.5) * s * 0.5, z + (r() - 0.5) * s * 2, s * (0.6 + r() * 0.7)]);
        };
      keys.forEach((k) => {
        const p = G[k].position;
        for (let n = 0; n < 9; n++) {
          const a = r() * 6.28,
            d = (ST[k].r || 14) * (1.2 + r() * 1.5);
          add(p.x + Math.cos(a) * d, p.y - 13 - r() * 8, p.z + Math.sin(a) * d, 2.6 + r() * 3.2);
        }
      });
      for (let n = 0; n < 60; n++) {
        const a = r() * 6.28,
          d = RAD * 1.9 + r() * 190;
        add(Math.cos(a) * d, -14 + r() * 54, Math.sin(a) * d, 5 + r() * 9);
      }
      clouds = new THREE.InstancedMesh(
        new THREE.IcosahedronGeometry(1, 3),
        new THREE.MeshStandardMaterial({ roughness: 1, envMapIntensity: 0.6 }),
        L.length,
      );
      L.forEach(([a, b, c, s], n) => {
        o3.position.set(a, b, c);
        o3.rotation.set(0, 0, 0);
        o3.scale.set(s, s * 0.72, s);
        o3.updateMatrix();
        clouds.setMatrixAt(n, o3.matrix);
      });
      clouds.frustumCulled = false;
      scene.add(clouds);
    }
    if (air.includes('bubbles')) {
      const r = rng(6),
        n = 520,
        L = Array.from({ length: n }, (_, j) => {
          const p = G[keys[j % keys.length]].position;
          return [p.x + (r() - 0.5) * 60, p.y - 22, p.z + (r() - 0.5) * 60, 0.1 + r() * r() * 0.55, r() * 70, 1.2 + r() * 2];
        }),
        m = new THREE.InstancedMesh(
          new THREE.SphereGeometry(1, 14, 10),
          new THREE.MeshPhysicalMaterial({
            color: '#ffffff',
            transparent: true,
            opacity: 0.34,
            roughness: 0.05,
            depthWrite: false,
            envMapIntensity: 2,
          }),
          n,
        );
      m.frustumCulled = false;
      scene.add(m);
      airT.push((t) => {
        L.forEach((b, j) => {
          o3.position.set(b[0] + Math.sin(t + b[4]) * 0.5, b[1] + ((b[4] + t * b[5]) % 70), b[2] + Math.cos(t * 0.8 + b[4]) * 0.5);
          o3.rotation.set(0, 0, 0);
          o3.scale.setScalar(b[3]);
          o3.updateMatrix();
          m.setMatrixAt(j, o3.matrix);
        });
        m.instanceMatrix.needsUpdate = true;
      });
    }
    if (air.includes('stars')) {
      const r = rng(7),
        p = [];
      for (let n = 0; n < 1600; n++) {
        const a = r() * 6.28,
          e = Math.asin(r() * 1.7 - 0.7);
        p.push(Math.cos(a) * Math.cos(e) * 700, Math.sin(e) * 700, Math.sin(a) * Math.cos(e) * 700);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
      const m = new THREE.Points(
        g,
        new THREE.PointsMaterial({ color: '#fff', size: 2.2, sizeAttenuation: false, transparent: true, fog: false, depthWrite: false }),
      );
      m.frustumCulled = false;
      scene.add(m);
      airT.push(() => {
        m.position.copy(cam.position);
        m.material.opacity = 0.1 + mixS('dark') * 0.9;
      });
    }
    ['fish', 'birds']
      .filter((k) => air.includes(k))
      .forEach((kind) => {
        const r = rng(9),
          F = [];
        for (let s = 0; s < 9; s++) {
          const c = G[keys[s % keys.length]].position,
            rad = 22 + r() * 10,
            h = 7 + r() * 12,
            sp = (0.1 + r() * 0.09) * (s % 2 ? 1 : -1),
            col = [COL.c4, COL.c1, COL.primary, COL.c3][s % 4];
          for (let n = 0; n < 22; n++)
            F.push([
              c.clone().add(P.copy(c).setY(0).normalize().multiplyScalar(-42)),
              rad + (r() - 0.5) * 5,
              h + (r() - 0.5) * 3.4,
              sp,
              s * 1.4 - n * 0.035 * Math.sign(sp) + r() * 0.08,
              r() * 6,
              col,
            ]);
        }
        const m = new THREE.InstancedMesh(K.swimmer(kind), new THREE.MeshStandardMaterial({ roughness: 0.4 }), F.length),
          c = new THREE.Color();
        F.forEach((f, n) => m.setColorAt(n, c.set(f[6])));
        m.frustumCulled = false;
        scene.add(m);
        airT.push((t) => {
          F.forEach((f, n) => {
            const a = f[4] + t * f[3];
            o3.position.set(f[0].x + Math.cos(a) * f[1], f[0].y + f[2] + Math.sin(t * 0.8 + f[5]) * 0.5, f[0].z + Math.sin(a) * f[1]);
            o3.rotation.set(0, -a + (f[3] > 0 ? -Math.PI / 2 + Math.PI : -Math.PI / 2) + Math.sin(t * 6 + f[5]) * 0.14 + Math.PI, 0);
            o3.scale.setScalar(0.8);
            o3.updateMatrix();
            m.setMatrixAt(n, o3.matrix);
          });
          m.instanceMatrix.needsUpdate = true;
        });
      });

    const pick = (lib, v, d, name) => {
      if (typeof v === 'function') return v;
      const f = lib[v === undefined ? d : v];
      if (!f) throw new Error(`Unknown ${name} "${v}". Use: ${Object.keys(lib).join(', ')} or a function`);
      return f;
    };
    const land = pick(K.LANDMARK, OPT.landmark, 'orrery', 'landmark')(COL, K),
      lg = new THREE.Group();
    lg.add(land.group);
    lg.position.set(0, OPT.landmarkY === undefined ? 30 : OPT.landmarkY, 0);
    lg.scale.setScalar(OPT.landmarkScale || Math.min(1, RAD / 95));
    scene.add(lg);
    const fl = [].concat(OPT.flora === undefined ? 'trees' : OPT.flora).filter((f) => f && f !== 'none');
    fl.forEach((name, fi) => {
      const F = typeof name === 'object' ? name : K.FLORA[name];
      if (!F) throw new Error(`Unknown flora "${name}". Use: ${Object.keys(K.FLORA).join(', ')}`);
      const r = rng(11 + fi),
        L = [],
        cnt = Math.round(22 / fl.length);
      keys.forEach((k) => {
        const rad = ST[k].r;
        if (!rad) return;
        for (let n = 0; n < cnt; n++) {
          const a = Math.PI * (1.02 + r() * 0.96),
            d = rad * (0.7 + r() * 0.2);
          L.push([w(k, Math.cos(a) * d, 0, Math.sin(a) * d), 0.8 + r() * 0.9]);
        }
        for (const s of [-1, 1])
          for (let n = 0; n < Math.ceil(3 / fl.length); n++) {
            const a = s > 0 ? -0.1 + r() * 0.35 : Math.PI + 0.1 - r() * 0.35;
            L.push([w(k, Math.cos(a) * rad * 0.84, 0, Math.sin(a) * rad * 0.84), 0.7 + r() * 0.6]);
          }
      });
      if (!L.length) return;
      const m = new THREE.InstancedMesh(F.geo(K), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.75 }), L.length),
        c = new THREE.Color();
      L.forEach(([p, s], n) => {
        o3.position.copy(p);
        o3.rotation.set(0, n * 1.7, 0);
        o3.scale.set(s, s * (0.9 + (n % 5) * 0.08), s);
        o3.updateMatrix();
        m.setMatrixAt(n, o3.matrix);
        m.setColorAt(n, c.set(F.cols[n % F.cols.length]));
      });
      m.castShadow = m.receiveShadow = true;
      m.frustumCulled = false;
      scene.add(m);
    });

    // Data objects
    const sk = { a: SKY.light, b: SKY.light, t: 1 },
      c1 = new THREE.Color(),
      c2 = new THREE.Color(),
      mixS = (k) => mixN(sk.a[k], sk.b[k], sk.t),
      mixC = (o, k) => o.set(sk.a[k]).lerp(c2.set(sk.b[k]), sk.t);
    const V = {},
      X = { c: COL, series: {}, keep: {}, hot: -1, dark: () => mixS('dark'), pointScale: { value: 800 } },
      O = {},
      L = {},
      cheerers = [];
    keys.forEach((k) =>
      (ST[k].objects || []).forEach((o) => {
        if (O[o.id]) throw new Error(`Object id "${o.id}" is used twice`);
        const f = W3D.OBJ[o.type];
        if (!f) throw new Error(`Object "${o.id}": unknown type "${o.type}". Use: ${Object.keys(W3D.OBJ).join(', ')}`);
        const q = f(o, X),
          hold = new THREE.Group();
        if (o.type !== 'gears' && o.at) hold.position.set(...o.at);
        if (o.scale) hold.scale.setScalar(o.scale);
        if (o.ry) hold.rotation.y = o.ry;
        hold.add(q.group);
        G[k].add(hold);
        O[o.id] = { ...q, k, hold, get: (s) => V[s ? `${o.id}.${s}` : o.id] || 0 };
        if (q.cheer) cheerers.push(o.id);
        for (const a in q.anchors) L[`${o.id}:${a}`] = { ...q.anchors[a], hold };
      }),
    );
    // Roadmap station: platforms that rise one by one, with an optional block-letter word behind them
    const plats = [];
    let word = null;
    if (roadK) {
      const D = ST[roadK].road;
      D.platforms.forEach((pf, k) => {
        const g = new THREE.Group(),
          p = plat(k),
          top = new THREE.Group(),
          [ig, anim] = pick(W3D.ICON, pf.icon, 'flag', 'icon')(COL, K);
        g.position.set(...p);
        g.add(K.island(5.2, 4.2, 40 + k * 5, terrain, terrain.pits), top);
        top.position.set(0.9, 0, -1.7);
        top.add(ig);
        G[roadK].add(g);
        plats.push({ g, top, p, anim });
        if (pf.label)
          L[`${D.id}:${k}`] = { hold: G[roadK], html: pf.label, cls: 'sm hi', f: (v) => v.set(p[0] + 0.9, p[1] + 5.9, p[2] - 1.7) };
      });
      if (D.word) {
        const n = K.pixels(D.word).length * 3,
          h = W3D.OBJ.blocks(
            {
              id: `${D.id}.word`,
              n,
              size: 1,
              seed: 5,
              stagger: 1.5,
              arc: 8,
              formations: [
                { type: 'away', y: -40 },
                { type: 'text', text: D.word, width: Math.min(28, String(D.word).length * 4.6), color: [COL.primary, COL.primaryAlt] },
              ],
              hideAt: 0,
            },
            X,
          );
        word = h;
        G[roadK].add(h.group);
      }
    }

    const hero = new THREE.Group(),
      guide = OPT.guide === 'none' ? null : pick(K.GUIDE, OPT.guide, 'rover', 'guide')(COL, K),
      turn = new THREE.Group();
    if (guide) {
      turn.add(guide.group);
      hero.add(turn);
      turn.scale.setScalar(OPT.guideScale || 0.85);
    }
    scene.add(hero);
    const hs = { u: 0, lu: 0, sp: 0, face: 0 },
      PM = new THREE.Matrix4(),
      FR = new THREE.Frustum(),
      SPH = new THREE.Sphere();
    let lastRe = -1;
    function skyTo(k) {
      if (SKY[k] === sk.b) return;
      const f = {};
      for (const n of ['top', 'mid', 'bot', 'fog', 'sun', 'cloud']) f[n] = '#' + mixC(c1, n).getHexString();
      for (const n of ['si', 'hi', 'ei', 'dark']) f[n] = mixS(n);
      sk.a = f;
      sk.b = SKY[k];
      sk.t = 0;
    }
    function tick(t, dt, foc, far) {
      const cp = cam.position;
      mixC(su.top.value, 'top');
      mixC(su.mid.value, 'mid');
      mixC(su.bot.value, 'bot');
      mixC(scene.fog.color, 'fog');
      mixC(sun.color, 'sun');
      sun.intensity = mixS('si');
      hemi.intensity = mixS('hi');
      scene.environmentIntensity = mixS('ei');
      su.sg.value = OPT.sunDisc === false ? 0 : 1 - mixS('dark') * 0.6;
      if (clouds) mixC(clouds.material.color, 'cloud');
      sky.position.copy(cp);
      sun.target.position.copy(foc);
      sun.position.copy(foc).add(P.set(-16, 34, 22).applyAxisAngle(UP, Math.atan2(foc.x, foc.z)));
      land.update(t, dt);
      airT.forEach((f) => f(t));
      cam.updateMatrixWorld();
      PM.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      FR.setFromProjectionMatrix(PM);
      const vis = {};
      keys.forEach((k) => {
        const p = G[k].position;
        SPH.center.set(p.x, p.y + 4, p.z);
        SPH.radius = ST[k].r ? ST[k].r + 18 : RN * 8 + 24;
        vis[k] = G[k].visible = SPH.center.distanceTo(cp) - SPH.radius < scene.fog.far && FR.intersectsSphere(SPH);
      });
      for (const id in O) {
        const o = O[id];
        if (vis[o.k] || far) o.update(o.get, t, dt);
      }
      if (roadK) {
        const D = ST[roadK].road,
          v = V[D.id] || 0,
          end = V._end || 0;
        plats.forEach((p, k) => {
          const e = cl(v - k),
            s = ease(e);
          p.g.visible = e > 0.001;
          p.g.position.y = p.p[1] - (1 - s) * 22;
          p.g.rotation.y = (1 - s) * 2.2;
          p.top.scale.setScalar(Math.max(0.001, K.back(cl((e - 0.62) / 0.38))));
          if (p.anim) p.anim(t);
        });
        if (word) {
          const k = Math.max(0, v - 1),
            a = plat(0),
            z = v < 1 ? 1 - v : 0;
          word.group.position.set(a[0] - 1 + 10.5 * k + z * 6, a[1] + 9.5 + 2.6 * k - z * 2 - end * 120, a[2] - 34 + 2.6 * k);
          word.group.scale.setScalar(portrait ? 0.66 : 1);
          word.update(() => V[`${D.id}.word`] || 0, t, dt);
        }
        const re = Math.min(N, ST[roadK].u0 + 0.6 + (v > 0 ? 1.4 + v - 0.55 : 0) + end * (N - ST[roadK].u0));
        if (re !== lastRe) {
          lastRe = re;
          rg.setDrawRange(0, Math.floor(re * SEG) * 24);
          const c = tk.findIndex((n) => n[0] > re);
          ticks.count = c < 0 ? tk.length : c;
        }
      }
      const du = hs.u - hs.lu;
      hs.lu = hs.u;
      hs.sp = mixN(hs.sp, Math.min(1, (Math.abs(du) / Math.max(dt, 0.001)) * 1.4), 1 - Math.exp(-dt * 8));
      at(hs.u, P);
      tan(hs.u, T);
      hero.position.copy(P);
      const want = Math.atan2(cp.x - P.x, cp.z - P.z),
        mv = Math.atan2(T.x, T.z),
        ds = Math.atan2(Math.sin(mv - want), Math.cos(mv - want)),
        goal = want + ds * hs.sp * 0.75;
      let d = goal - hs.face;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      hs.face += d * (1 - Math.exp(-dt * 6));
      turn.rotation.y = hs.face;
      if (guide) guide.update(t, dt, hs.sp, Math.max(0, ...cheerers.map((c) => V[c] || 0)));
    }
    return { R, scene, cam, V, X, O, L, ST, G, keys, RAD, sk, skyTo, tick, hs, at, w, plat, roadK, RN, sun, v3, THREE };
  }

  /* ================= Beats: target states ================= */
  const VIEW = {
    hero: [
      [-3, 7.5, 40],
      [0, 6.5, 0],
    ],
    front: [
      [0, 8, 33],
      [0, 6, 0],
    ],
    left: [
      [-5, 9, 33],
      [0, 6, 0],
    ],
    right: [
      [10, 7.5, 31],
      [0, 5.6, 0],
    ],
    high: [
      [-1, 13, 32],
      [1, 2, 0],
    ],
    tall: [
      [-2, 8.5, 37],
      [0, 7.4, 0],
    ],
    wide: [
      [0, 9, 41],
      [0.5, 8.4, 0],
    ],
    low: [
      [-6, 4, 32],
      [0.6, 10, -2],
    ],
    close: [
      [3, 6, 23],
      [0, 4, 0],
    ],
    under: [
      [5, -9, 34],
      [1.5, -6.6, 6],
    ],
    center: [
      [0, 6, 34],
      [0, 6, 0],
    ],
  };
  const val = (d) => (Array.isArray(d) ? d[0] : d),
    CHN = new Set(['_end']);
  B.forEach((b) => Object.keys(b.set || {}).forEach((k) => CHN.add(k)));
  const roadKey = Object.keys(STORY.stations).find((k) => STORY.stations[k].road),
    order = Object.keys(STORY.stations),
    FULL = [];
  {
    const s = {};
    CHN.forEach((k) => (s[k] = 0));
    B.forEach((b) => {
      for (const k in b.set || {}) s[k] = val(b.set[k]);
      s._end = roadKey && order.indexOf(b.at) > order.indexOf(roadKey) ? 1 : 0;
      FULL.push({ ...s });
    });
  }
  const tw = {},
    camS = { p: null, a: null, off: [0, 0], far: 0 },
    mv = { t: 1, d: 1 };
  let portrait = false,
    aspect = 1.78;
  function pose(k) {
    const b = B[k],
      s = W.ST[b.at],
      v3 = W.v3,
      a = v3(),
      p = v3(),
      m = portrait ? 1.62 : aspect < 1.5 ? 1.18 : 1;
    let f = m;
    if (b.view === 'aerial') {
      const d = W.G[b.at].position.clone().setY(0).normalize();
      p.copy(d)
        .multiplyScalar(W.RAD * 1.75 + 30)
        .setY(W.RAD * 1.15 + 40);
      a.copy(d)
        .multiplyScalar(W.RAD * 0.12)
        .setY(14);
      f = portrait ? 1.4 : 1;
    } else if (b.step !== undefined) {
      const c = W.plat(b.step);
      a.copy(W.w(b.at, c[0], c[1] + 3.1, c[2] - 1));
      p.copy(W.w(b.at, c[0] + 1.5, c[1] + 6, c[2] + 19));
    } else if (s.road && !b.cam) {
      const c = W.plat(0);
      a.copy(W.w(b.at, c[0], c[1] + 7, c[2] - 10));
      p.copy(W.w(b.at, c[0] - 7, c[1] + 7, c[2] + 40));
    } else {
      const v = b.cam ? [b.cam, b.look || [0, 6, 0]] : VIEW[b.view || (b.cover ? 'hero' : b.layout === 'center' ? 'center' : 'front')];
      if (!v) throw new Error(`Beat ${k + 1}: unknown view "${b.view}". Use: ${Object.keys(VIEW).join(', ')}, aerial`);
      a.copy(W.w(b.at, ...v[1]));
      p.copy(W.w(b.at, ...v[0]));
      if (b.layout === 'center' && portrait) f *= 1.3;
    }
    p.sub(a).multiplyScalar(f).add(a);
    return {
      p,
      a,
      off: portrait
        ? [0, b.layout === 'wide' ? 0.3 : 0.19]
        : b.layout === 'center'
          ? [0, innerHeight < 480 ? 0.17 : 0.05]
          : b.layout === 'wide'
            ? [0.27, 0]
            : [b.cover ? 0.215 : 0.185, innerHeight < 480 && b.ui ? -0.07 : 0],
      far: b.view === 'aerial' ? 1 : 0,
    };
  }
  const guideU = (b) => {
    const s = W.ST[b.at];
    if (s.road) return s.u0 + (b.step === undefined ? 0.55 : b.step + 2 - 0.27);
    return s.u0 + 2 * (b.guide === undefined ? (b.layout === 'wide' ? 0.62 : b.layout === 'center' ? 0.5 : 0.2) : b.guide);
  };
  function go(k, o = {}) {
    k = cl(k, 0, B.length - 1);
    const was = i,
      b = B[k],
      cut = o.cut || RM;
    i = k;
    body.dataset.i = k;
    try {
      history.replaceState(null, '', location.pathname + location.search + '#' + (k + 1));
    } catch (e) {}
    if (W) {
      const A = B[was],
        fly = b.at !== A.at || b.view === 'aerial' || A.view === 'aerial',
        near = !cut && !fly,
        d = cut || o.first ? 0.001 : near ? 1.9 : b.view === 'aerial' || A.view === 'aerial' ? 3.4 : 2.9,
        T = pose(k),
        F = { p: camS.p.clone(), a: camS.a.clone(), off: [...camS.off], far: camS.far },
        mid = F.p.clone().add(T.p).multiplyScalar(0.5);
      if (fly) mid.addScaledVector(mid.clone().setY(0).normalize(), Math.min(28, F.p.distanceTo(T.p) * 0.3)).y += 7;
      Object.assign(mv, {
        t: 0,
        d,
        F,
        T,
        near: near || cut,
        c: new W.THREE.CatmullRomCurve3([F.p, mid, T.p], false, 'centripetal'),
        u0: W.hs.u,
        u1: guideU(b),
        roll: fly ? Math.sign(k - was || 1) * 0.11 : 0,
      });
      const fwd = k >= was;
      W.X.hot = -1;
      W.X.series = {};
      W.X.keep = {};
      CHN.forEach((c) => {
        const to = FULL[k][c],
          cur = W.V[c] === undefined ? to : W.V[c],
          sp = (b.set || {})[c];
        if (cur === to || cut) {
          delete tw[c];
          W.V[c] = to;
          return;
        }
        const ar = Array.isArray(sp),
          du = ar && sp[1] ? sp[1] : 1.8;
        tw[c] = {
          f: cur,
          to,
          t: -(fwd ? (ar && sp[2]) || 0 : 0),
          d: fwd ? du : Math.min(du, 1.5),
          lin: /\./.test(c) || c === (roadKey && STORY.stations[roadKey].road.id),
        };
      });
      W.skyTo(b.sky || 'light');
      if (cut) W.sk.t = 1;
    }
    say(b, W && !cut && !o.first ? mv.d * (mv.near ? 0.28 : 0.52) : 0);
    chrome();
    if (live.on) push(true);
  }

  /* ================= Text layer (real HTML, always crisp) ================= */
  const cap = $('#cap'),
    fmt = (x) => (typeof x === 'number' ? x.toLocaleString(STORY.lang || 'en') : x);
  let sayT = 0,
    cnt = 0;
  const bigH = (g) =>
    !g
      ? ''
      : typeof g === 'string'
        ? `<div class="big">${g}</div>`
        : `<div class="big${String(g.text || fmt(g.n)).length > 5 ? ' long' : ''}">${g.pre ? `<small>${g.pre}</small>` : ''}<b${typeof g.n === 'number' ? ` data-n="${g.n}"` : ''}>${g.text || fmt(g.n)}</b>${g.unit ? `<small>${g.unit}</small>` : ''}</div>`;
  const listH = (l, k) =>
    l
      ? `<ol class="${k}${l.length > 3 ? ' two' : ''}">${l.map((x) => `<li><b>${x.t || x[0]}</b>${x.d || x[1] || ''}</li>`).join('')}</ol>`
      : '';
  function say(b, delay) {
    clearTimeout(sayT);
    cancelAnimationFrame(cnt);
    cap.classList.remove('in');
    body.classList.remove('lab');
    $('#ui').className = '';
    const run = () => {
      const s = SKY[b.sky || 'light'];
      body.classList.toggle('dark', !!s.dark);
      document.documentElement.style.setProperty('--halo', s.halo);
      cap.className = (b.cover ? 'cover ' : '') + (b.layout || '');
      const logo = b.cover && STORY.brand && STORY.brand.logo ? `<img src="${STORY.brand.logo}" alt="">` : '';
      cap.innerHTML = [
        logo || (b.tag ? `<span class="tag">${b.tag}</span>` : ''),
        `<h1>${b.h}</h1>`,
        b.big ? `<div id="B">${bigH(b.big)}</div>` : '',
        b.p ? `<p id="Pp">${b.p}</p>` : '',
        b.list ? listH(b.list, b.asks ? 'qs' : 'nx') : '',
        b.f ? `<p class="f">${b.f}</p>` : '',
      ]
        .filter(Boolean)
        .map((h, n) => `<div class="ln" style="--n:${n}">${h}</div>`)
        .join('');
      ui(b.ui);
      labels(b.labels);
      fit();
      void cap.offsetWidth;
      cap.classList.add('in');
      body.classList.add('lab');
      const n = cap.querySelector('[data-n]');
      if (n && !RM && !b.ui && +n.dataset.n > 10 && delay) {
        const to = +n.dataset.n,
          t0 = performance.now(),
          f = (t) => {
            const e = cl((t - t0) / 1300);
            n.textContent = fmt(e < 1 ? Math.round(to * (1 - Math.pow(1 - e, 3))) : to);
            if (e < 1) cnt = requestAnimationFrame(f);
          };
        cnt = requestAnimationFrame(f);
      }
      cap.querySelectorAll('.qs li').forEach((l, n, all) => {
        l.tabIndex = 0;
        l.onclick = () => {
          if (!W) return;
          W.X.hot = W.X.hot === n ? -1 : n;
          all.forEach((x, m) => x.classList.toggle('on', m === W.X.hot));
        };
      });
    };
    delay ? (sayT = setTimeout(run, delay * 1000)) : run();
    $('#src div').innerHTML = b.src || T9.noSource;
    $('#note div').innerHTML = b.notes || '';
  }
  /** Shrink the caption only as far as needed. Below 0.8 the verifier fails the step: cut words instead. */
  function fit() {
    let s = 1;
    const u = $('#ui'),
      lim = () => {
        const r = cap.getBoundingClientRect(),
          top = $('#prog').getBoundingClientRect().top - 6,
          uR = u.classList.contains('on') ? u.getBoundingClientRect() : null;
        return (
          r.top < (portrait && uR ? uR.bottom : 4) ||
          r.bottom > (uR && uR.top > r.top && !portrait ? uR.top : top) ||
          [...cap.querySelectorAll('.ln')].some((e) => e.scrollWidth > cap.clientWidth + 2)
        );
      };
    for (; s > 0.6; s -= 0.05) {
      cap.style.setProperty('--fs', s);
      if (!lim()) break;
    }
    cap.dataset.fs = s.toFixed(2);
  }
  function ui(d) {
    const u = $('#ui');
    u.innerHTML = '';
    u.onclick = null;
    u.className = d && W ? 'on' : '';
    if (!d || !W) return;
    let ch = d.start || 0,
      v = d.slider ? d.slider.value : 0;
    const put = (r) => {
      if (!r) return;
      if (r.big !== undefined && $('#B')) $('#B').innerHTML = bigH(r.big);
      if (r.p !== undefined && $('#Pp')) $('#Pp').innerHTML = r.p;
    };
    if (d.slider) {
      const s = d.slider,
        l = document.createElement('label');
      l.innerHTML = `${s.label}<input type="range" min="${s.min}" max="${s.max}" step="${s.step || 1}" value="${v}"><span></span>`;
      u.appendChild(l);
      l.querySelector('input').oninput = (e) => {
        v = +e.target.value;
        run();
      };
    }
    (d.choices || []).forEach((c, n) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.n = n;
      b.textContent = c.label;
      u.appendChild(b);
    });
    const run = (move) => {
      const c = (d.choices || [])[ch] || {};
      u.querySelectorAll('button').forEach((b, n) => b.classList.toggle('on', n === ch));
      if (d.slider) u.querySelector('label span').textContent = (d.slider.show || String)(v);
      W.X.series = c.series || {};
      W.X.keep = c.keep || {};
      if (move) for (const k in c.set || {}) tw[k] = { f: W.V[k] || 0, to: val(c.set[k]), t: 0, d: 1.6, lin: 1 };
      put(c);
      if (d.calc) put(d.calc(v, ch));
    };
    u.onclick = (e) => {
      const b = e.target.closest('button');
      if (b) {
        ch = +b.dataset.n;
        run(true);
      }
    };
    run(false);
  }
  let act = [];
  const lbE = {},
    labIds = (l) =>
      !l
        ? []
        : [].concat(l).flatMap((x) => {
            const r = W.L[x] ? [x] : Object.keys(W.L).filter((k) => k.startsWith(x + (x.includes(':') ? '.' : ':')));
            if (!r.length) console.error(`Label "${x}" matches no anchor`);
            return r;
          });
  function labels(l) {
    if (!W) return;
    act = labIds(l);
    for (const k in lbE) lbE[k].classList.toggle('in', act.includes(k));
    act.forEach((k, n) => {
      let e = lbE[k];
      if (!e) {
        e = lbE[k] = document.createElement('div');
        e.className = 'lb ' + (W.L[k].cls || '');
        e.dataset.k = k;
        $('#labs').appendChild(e);
        void e.offsetWidth;
      }
      e.style.setProperty('--n', n);
      e._o = undefined;
      e.classList.add('in');
    });
  }
  function place(w, h, dt) {
    const v = place.v || (place.v = W.v3()),
      box = [];
    act.forEach((k) => {
      const e = lbE[k],
        l = W.L[k],
        t = typeof l.html === 'function' ? l.html() : l.html;
      if (e._t !== t) {
        e.innerHTML = e._t = t;
        e._w = 0;
      }
      if (!e._w) {
        e._w = e.offsetWidth;
        e._h = e.offsetHeight;
      }
      l.f(v);
      l.hold.localToWorld(v);
      v.project(W.cam);
      const x = (v.x * 0.5 + 0.5) * w,
        y = (-v.y * 0.5 + 0.5) * h,
        g = e.classList.contains('gate') ? 0 : e.classList.contains('mid') ? 0.5 : 1;
      box.push({ e, x, y, g, ok: v.z < 1 });
    });
    // Push overlapping labels upwards so any data set stays readable
    box
      .sort((a, b) => b.y - a.y)
      .forEach((b, n) => {
        b.x = cl(b.x, b.e._w / 2 + 6, w - b.e._w / 2 - 6);
        let top = b.y - b.e._h * b.g,
          dy = 0;
        if (b.g === 1)
          for (let it = 0; it < 6; it++) {
            const o = box
              .slice(0, n)
              .find(
                (a) =>
                  a.g === 1 && Math.abs(a.x - b.x) < (a.e._w + b.e._w) / 2 + 3 && top + dy < a.top + a.e._h && top + dy + b.e._h > a.top,
              );
            if (!o) break;
            dy = o.top - b.e._h - top - 1;
          }
        if (top + dy < 6) dy = 6 - top;
        b.e._o = b.e._o === undefined ? dy : mixN(b.e._o, dy, 1 - Math.exp(-dt * 10));
        b.top = top + dy;
        b.e.style.transform = `translate3d(${b.x.toFixed(1)}px,${(b.y + b.e._o).toFixed(1)}px,0) translate(-50%,${-b.g * 100}%)`;
        b.e.style.visibility = b.ok ? 'visible' : 'hidden';
      });
  }

  /* ================= Loop ================= */
  let T = 0,
    last = 0,
    dpr = 1,
    slow = 0,
    fr = 0;
  const par = { x: 0, y: 0, tx: 0, ty: 0 },
    stats = { ms: 0 },
    hold = q.has('fixed');
  let t1, rt;
  function frame(now) {
    if (!W) return;
    requestAnimationFrame(frame);
    const raw = (now - last) / 1000;
    last = now;
    step(Math.min(raw, 0.05));
    if (raw < 0.2 && !document.hidden) {
      fr++;
      slow += raw;
      if (fr === 50) {
        const a = slow / 50;
        stats.ms = a * 1000;
        if (!hold && a > 0.026) {
          if (dpr > 0.75) {
            dpr = Math.max(0.75, dpr * 0.84);
            W.R.setPixelRatio(dpr);
            size();
          } else if (a > 0.04) W.sun.castShadow = false;
        }
        fr = 0;
        slow = 0;
      }
    }
  }
  function step(dt) {
    T += dt;
    for (const c in tw) {
      const k = tw[c];
      k.t += dt;
      if (k.t <= 0) continue;
      const e = cl(k.t / k.d);
      W.V[c] = mixN(k.f, k.to, k.lin ? ease(e) : e * (2 - e) * 0.35 + e * 0.65);
      if (e >= 1) {
        W.V[c] = k.to;
        delete tw[c];
      }
    }
    W.sk.t = Math.min(1, W.sk.t + dt / 2.2);
    if (mv.t < 1) {
      mv.t = Math.min(1, mv.t + dt / mv.d);
      const x = mv.t,
        e = mv.near ? ease(x) : x * x * x * (x * (x * 6 - 15) + 10);
      mv.c.getPoint(e, camS.p);
      camS.a.lerpVectors(mv.F.a, mv.T.a, e);
      if (x < 1) W.hs.u = mixN(mv.u0, mv.u1, ease(cl(x * 1.06)));
      else {
        camS.p.copy(mv.T.p);
        W.hs.u = mv.u1;
      }
      if (!mv.near) {
        W.at(W.hs.u, t1);
        t1.y += 2;
        camS.a.lerp(t1, Math.pow(Math.max(0, Math.sin(Math.PI * x)), 1.4) * 0.55);
      }
      camS.off = [mixN(mv.F.off[0], mv.T.off[0], e), mixN(mv.F.off[1], mv.T.off[1], e)];
      camS.far = mixN(mv.F.far, mv.T.far, e);
    }
    const c = W.cam,
      s = Math.sin(Math.PI * cl(mv.t)),
      am = RM ? 0 : camS.p.distanceTo(camS.a) * 0.035,
      w = innerWidth,
      h = innerHeight;
    par.x += (par.tx - par.x) * Math.min(1, dt * 3);
    par.y += (par.ty - par.y) * Math.min(1, dt * 3);
    rt.subVectors(camS.a, camS.p)
      .cross(c.up.set(0, 1, 0))
      .normalize();
    c.position.copy(camS.p).addScaledVector(rt, (Math.sin(T * 0.23) * 0.8 + par.x) * am);
    c.position.y += (Math.sin(T * 0.31) * 0.35 - par.y * 0.7) * am;
    if (!mv.near && mv.roll) c.up.applyAxisAngle(t1.subVectors(camS.a, camS.p).normalize(), mv.roll * s * s);
    c.lookAt(camS.a);
    c.fov = (portrait ? 50 : 38) + (mv.near ? 0 : s * 13);
    const f = W.scene.fog,
      fg = (STORY.world || {}).fog || 1;
    f.near = mixN((portrait ? 85 : 58) * fg, 200, camS.far);
    f.far = mixN((portrait ? 290 : 235) * fg, 720, camS.far);
    c.setViewOffset(w, h, -camS.off[0] * w, camS.off[1] * h, w, h);
    c.updateProjectionMatrix();
    W.X.pointScale.value = h * dpr * (portrait ? 0.62 : 1);
    W.tick(T, dt, camS.a, camS.far > 0.01);
    W.R.render(W.scene, c);
    if (body.classList.contains('lab')) place(w, h, dt);
  }
  function size() {
    const w = innerWidth,
      h = innerHeight;
    aspect = w / h;
    portrait = aspect < 0.9;
    body.classList.toggle('port', portrait);
    if (W) {
      W.R.setSize(w, h, false);
      W.cam.aspect = aspect;
    }
  }

  /* ================= Navigation ================= */
  const next = () => {
      if (!live.follow && i < B.length - 1) go(i + 1);
    },
    prev = () => {
      if (!live.follow && i > 0) go(i - 1);
    };
  const chs = CH.map((c, n) => ({ c, s: B.map((b, k) => (b.ch === n ? k : -1)).filter((k) => k >= 0) })).filter((x) => x.s.length);
  $('#prog').innerHTML = chs
    .map(
      ({ c, s }) =>
        `<div class="ch"><button type="button" class="nm" data-k="${s[0]}">${c}</button><span>${s.map((k) => `<button type="button" data-k="${k}" aria-label="${k + 1}"></button>`).join('')}</span></div>`,
    )
    .join('');
  function chrome() {
    document.querySelectorAll('#prog button').forEach((b) => {
      const k = +b.dataset.k;
      b.classList.toggle('done', k <= i);
      b.classList.toggle('cur', b.classList.contains('nm') ? CH[B[i].ch] === b.textContent : k === i);
    });
    $('#prev').disabled = i === 0;
    $('#next').disabled = i === B.length - 1;
    const s = $('#still');
    if (s) s.src = `stills/${portrait ? 'p' : 'w'}${String(i + 1).padStart(2, '0')}.jpg`;
  }
  $('#prog').onclick = (e) => {
    const b = e.target.closest('button');
    if (b && !live.follow) go(+b.dataset.k);
  };
  $('#next').onclick = next;
  $('#prev').onclick = prev;
  $('#next').setAttribute('aria-label', T9.next);
  $('#prev').setAttribute('aria-label', T9.prev);
  const pan = (id) => ['#src', '#note'].forEach((p) => $(p).classList.toggle('open', p === id && !$(p).classList.contains('open')));
  $('#bS').textContent = $('#src>b').textContent = T9.data;
  $('#bN').textContent = $('#note>b').textContent = T9.notes;
  $('#bP').textContent = T9.sync;
  $('#bS').onclick = () => pan('#src');
  $('#bN').onclick = () => pan('#note');
  addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase(),
      tg = e.target.tagName;
    if (k === 'escape') return pan();
    if (k === 'f') {
      document.fullscreenElement
        ? document.exitFullscreen()
        : document.documentElement.requestFullscreen && document.documentElement.requestFullscreen().catch(() => {});
      return;
    }
    if (k === 's') return pan('#src');
    if (k === 'n') return pan('#note');
    if (live.follow || (tg === 'INPUT' && k.startsWith('arrow'))) return;
    if ((k === ' ' || k === 'enter') && (tg === 'BUTTON' || tg === 'LI')) {
      if (tg === 'LI') e.target.click();
      return;
    }
    if (['arrowright', 'arrowdown', ' ', 'pagedown', 'enter'].includes(k)) {
      e.preventDefault();
      next();
    } else if (['arrowleft', 'arrowup', 'pageup', 'backspace'].includes(k)) {
      e.preventDefault();
      prev();
    } else if (k === 'home') go(0);
    else if (k === 'end') go(B.length - 1);
    else if (/^[1-9]$/.test(k) && chs[k - 1]) go(chs[k - 1].s[0]);
    else if (k === 'p') present(!live.on);
  });
  let sx = null,
    sy = 0,
    swiped = 0;
  addEventListener(
    'touchstart',
    (e) => {
      sx = e.touches.length === 1 && !e.target.closest('input,.pan') ? e.touches[0].clientX : null;
      sy = e.touches[0].clientY;
    },
    { passive: true },
  );
  addEventListener(
    'touchend',
    (e) => {
      if (sx === null) return;
      const dx = e.changedTouches[0].clientX - sx,
        dy = e.changedTouches[0].clientY - sy;
      sx = null;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 40) return;
      swiped = Date.now();
      (Math.abs(dx) > Math.abs(dy) ? dx : dy) < 0 ? next() : prev();
    },
    { passive: true },
  );
  addEventListener('click', (e) => {
    if (Date.now() - swiped < 500 || e.target.closest('button,input,label,.pan,#ui,li,#prog,a')) return;
    if ($('.pan.open')) return pan();
    e.clientX < innerWidth * 0.18 ? prev() : next();
  });
  addEventListener(
    'pointermove',
    (e) => {
      if (e.pointerType === 'mouse' && !hold) {
        par.tx = (e.clientX / innerWidth) * 2 - 1;
        par.ty = (e.clientY / innerHeight) * 2 - 1;
      }
    },
    { passive: true },
  );
  let rs;
  addEventListener('resize', () => {
    size();
    clearTimeout(rs);
    rs = setTimeout(() => {
      if (W) {
        const t = pose(i);
        camS.p.copy(t.p);
        camS.a.copy(t.a);
        camS.off = [...t.off];
        mv.t = 1;
        W.hs.u = guideU(B[i]);
        for (const k in lbE) lbE[k]._w = 0;
      }
      fit();
      chrome();
    }, 60);
  });

  /* ================= Live presenter sync (same protocol as the 2D engine; only inside a hosted app) ================= */
  const live = { on: false, follow: false, since: 0, tab: 't' + Math.random().toString(36).slice(2) },
    db = () => window.crewly && window.crewly.db,
    push = (on) => {
      if (db())
        db()
          .set('live', 'state', { tab: live.tab, slide: i, build: 0, on: !!on, since: live.since, at: Date.now() })
          .catch(() => {});
    },
    pill = (t) => {
      $('#pill').textContent = t;
      $('#pill').className = t ? 'on' : '';
    };
  let hb, rel;
  function present(on) {
    if (live.follow && on) return;
    live.on = on;
    clearInterval(hb);
    if (on) {
      live.since = Date.now();
      pill(db() ? '● ' + T9.presenting : T9.noSync);
      push(true);
      hb = setInterval(() => push(true), 20000);
    } else {
      pill('');
      push(false);
    }
  }
  const free = () => {
      live.follow = false;
      body.classList.remove('follow');
      pill('');
      clearTimeout(rel);
    },
    recv = (d) => {
      if (!d || d.tab === live.tab) return;
      if (!d.on) {
        if (live.follow) free();
        return;
      }
      if (live.on && d.since > live.since) present(false);
      if (live.on) return;
      live.follow = true;
      body.classList.add('follow');
      pill('● ' + T9.following);
      if (d.slide !== i) go(d.slide || 0);
      clearTimeout(rel);
      rel = setTimeout(free, 60000);
    };
  if (window.crewly && window.crewly.ready)
    window.crewly.ready
      .then(() => {
        body.classList.add('hosted');
        db()
          .get('live', 'state')
          .then((r) => {
            if (r && r.data && r.data.on && Date.now() - (r.data.at || 0) < 45000) recv(r.data);
          })
          .catch(() => {});
        db().subscribe('live', (c) => {
          if (c && c.id === 'state' && c.doc) recv(c.doc.data);
        });
      })
      .catch(() => {});
  $('#bP').onclick = () => present(!live.on);

  /* ================= Start. No WebGL, or context lost: pre-rendered stills with the same text and stepping ================= */
  function fallback(why) {
    if (body.classList.contains('nogl')) return;
    W = null;
    body.classList.add('nogl');
    body.dataset.why = why;
    cv.remove();
    const m = document.createElement('img');
    m.id = 'still';
    m.alt = '';
    body.prepend(m);
    $('#labs').innerHTML = '';
    act = [];
    go(i, { cut: 1 });
  }
  const css = document.documentElement.style,
    br = STORY.brand || {};
  css.setProperty('--ink', COL.ink);
  css.setProperty('--btn', br.button || COL.primaryAlt);
  css.setProperty('--o', br.accentText || COL.primaryAlt);
  css.setProperty('--o1', br.accent || COL.primary);
  css.setProperty('--od', br.accentOnDark || COL.c4);
  if (br.font) css.setProperty('--sans', br.font);
  if (br.displayFont) css.setProperty('--disp', br.displayFont);
  document.documentElement.lang = STORY.lang || 'en';
  document.title = STORY.title;
  size();
  const h0 = /^#(\d+)/.exec(location.hash),
    start = h0 ? cl(+h0[1] - 1, 0, B.length - 1) : 0;
  i = start;
  try {
    if (q.has('nogl')) throw new Error('forced by ?nogl');
    if (!document.createElement('canvas').getContext('webgl2')) throw new Error('WebGL 2 is not available');
    W = build();
    t1 = W.v3();
    rt = W.v3();
    dpr = Math.min(devicePixelRatio || 1, portrait ? 2 : 1.75);
    W.R.setPixelRatio(dpr);
    size();
    Object.assign(W.V, FULL[start]);
    const p = pose(start);
    camS.p = p.p.clone();
    camS.a = p.a.clone();
    camS.off = [...p.off];
    camS.far = p.far;
    W.hs.u = W.hs.lu = guideU(B[start]);
    cv.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      fallback('context lost');
    });
    go(start, { first: 1 });
    W.sk.t = 1;
    step(0.016);
    requestAnimationFrame((t) => {
      last = t;
      requestAnimationFrame(frame);
    });
  } catch (e) {
    (q.has('nogl') ? console.info : console.error)('3D unavailable, showing stills:', e.message);
    fallback(e.message);
  }
  body.classList.add('ready');
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit);
  /** Test hook used by scripts/deck3d.mjs */
  window.__deck3d = {
    go,
    next,
    prev,
    count: B.length,
    stats,
    get i() {
      return i;
    },
    get gl() {
      return !!W;
    },
    get busy() {
      return mv.t < 1 || Object.keys(tw).length > 0;
    },
    settle() {
      go(i, { cut: 1 });
      if (W) for (let n = 0; n < 70; n++) step(0.05);
    },
    adv(s) {
      for (let n = 0; n < Math.round(s / 0.033); n++) step(0.033);
    },
    state: () => W && JSON.stringify([W.V, +W.hs.u.toFixed(6), camS.p.toArray().map((x) => +x.toFixed(3)), cap.innerText]),
    info: () =>
      W && {
        calls: W.R.info.render.calls,
        triangles: W.R.info.render.triangles,
        dpr,
        ms: stats.ms,
        counts: Object.fromEntries(
          Object.entries(W.O)
            .filter(([, o]) => o.count)
            .map(([k, o]) => [k, o.count]),
        ),
      },
  };
})();
