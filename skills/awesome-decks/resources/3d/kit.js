/* Awesome Decks 3D: geometry kit. Pure building blocks, no story and no brand. Exposes window.W3D.kit */
(function () {
  'use strict';
  const THREE = window.THREE,
    W3D = (window.W3D = window.W3D || {});
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const lerp = (a, b, t) => a + (b - a) * t;
  const io = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const out = (t) => 1 - Math.pow(1 - t, 3);
  const back = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : 1 + 2.4 * Math.pow(t - 1, 3) + 1.4 * Math.pow(t - 1, 2));
  /** Seeded random: the world must look the same on every load, or stills and rehearsals drift. */
  function rng(s) {
    return () => {
      s |= 0;
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const v3 = (x, y, z) => new THREE.Vector3(x, y, z);
  const mat = (color, o = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.5, metalness: 0, ...o });
  const pick = (c, i) => (Array.isArray(c) ? c[i % c.length] : c);

  /** Bake one colour into a geometry so several parts can be merged into one draw call. */
  function paint(g, color) {
    const c = new THREE.Color(color),
      n = g.attributes.position.count,
      a = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) c.toArray(a, i * 3);
    g.setAttribute('color', new THREE.BufferAttribute(a, 3));
    return g;
  }
  function merge(list) {
    return THREE.mergeGeometries(
      list.map((g) => {
        const h = g.index ? g.toNonIndexed() : g;
        h.deleteAttribute('uv');
        return h;
      }),
    );
  }
  function mesh(g, m, x = 0, y = 0, z = 0, shadow = true) {
    const o = new THREE.Mesh(g, m);
    o.position.set(x, y, z);
    o.castShadow = shadow;
    o.receiveShadow = true;
    return o;
  }
  const rbox = (w, h, d, r = 0.1, s = 2) => new THREE.RoundedBoxGeometry(w, h, d, s, r);

  /** Floating island: flat top, pitted underside. pits = 0 gives a smooth pebble. */
  function island(r, h, seed, col, pits = 30) {
    const R = rng(seed),
      g = new THREE.SphereGeometry(1, 104, 78),
      p = g.attributes.position,
      holes = [];
    for (let i = 0; i < pits; i++) {
      const a = R() * 6.283,
        y = -0.06 - R() * 0.75,
        q = Math.sqrt(1 - y * y);
      holes.push([v3(Math.cos(a) * q, y, Math.sin(a) * q), 0.1 + R() * 0.17]);
    }
    const cs = new Float32Array(p.count * 3),
      top = new THREE.Color(col.top),
      side = new THREE.Color(col.side),
      deep = new THREE.Color(col.deep),
      c = new THREE.Color(),
      v = v3(),
      d = v3();
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i);
      d.copy(v);
      let k = 0;
      for (const [q, s] of holes) {
        const t = d.distanceTo(q) / s;
        if (t < 1.15) k = Math.max(k, 1 - clamp((t - 0.72) / 0.43));
      }
      const an = Math.atan2(d.z, d.x),
        wob = 1 + 0.035 * Math.sin(5 * an + seed) + 0.025 * Math.sin(9 * an + seed * 2);
      if (d.y > 0.02) {
        v.set(d.x * r * wob, Math.min(0, -0.5 + d.y * 6), d.z * r * wob);
        c.copy(top);
      } else {
        const s = Math.pow(1 + d.y, 0.12) * (1 - 0.16 * k);
        v.set(d.x * r * s * wob, -0.42 + d.y * h * (1 - 0.05 * k), d.z * r * s * wob);
        c.copy(side).lerp(deep, clamp(k * 0.85 - d.y * 0.28));
        if (d.y > -0.04) c.lerp(top, 0.5);
      }
      p.setXYZ(i, v.x, v.y, v.z);
      c.toArray(cs, i * 3);
    }
    g.setAttribute('color', new THREE.BufferAttribute(cs, 3));
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7 }));
    m.receiveShadow = true;
    return m;
  }

  /* ---------- Formations: where each of n identical blocks sits ---------- */
  // 5x7 glyphs, one byte per column, lowest bit = top row
  const FONT = {
    0: '3E5149453E',
    1: '00427F4000',
    2: '4261514946',
    3: '2141454B31',
    4: '1814127F10',
    5: '2745454539',
    6: '3C4A494930',
    7: '0171090503',
    8: '3649494936',
    9: '064949291E',
    A: '7E1111117E',
    B: '7F49494936',
    C: '3E41414122',
    D: '7F4141221C',
    E: '7F49494941',
    F: '7F09090901',
    G: '3E4149497A',
    H: '7F0808087F',
    I: '00417F4100',
    J: '2040413F01',
    K: '7F08142241',
    L: '7F40404040',
    M: '7F020C027F',
    N: '7F0408107F',
    O: '3E4141413E',
    P: '7F09090906',
    Q: '3E4151215E',
    R: '7F09192946',
    S: '4649494931',
    T: '01017F0101',
    U: '3F4040403F',
    V: '1F2040201F',
    W: '3F4038403F',
    X: '6314081463',
    Y: '0708700807',
    Z: '6151494543',
    '%': '2313086462',
    '+': '08083E0808',
    '-': '0808080808',
    '.': '0060600000',
    '/': '2010080402',
    $: '242A7F2A12',
  };
  function pixels(str) {
    const px = [];
    [...String(str).toUpperCase()].forEach((ch, k) => {
      const f = FONT[ch];
      if (!f) return;
      for (let x = 0; x < 5; x++) {
        const b = parseInt(f.substr(x * 2, 2), 16);
        for (let y = 0; y < 7; y++) if ((b >> y) & 1) px.push([k * 6 + x, 6 - y]);
      }
    });
    return px;
  }

  /**
   * Each formation returns { pos: Vector3[] | (i,t,p)=>void, scale: number, order?: number[] (0..1, who leaves first), top?: y, w?: width }.
   * `s` is the block edge used for spacing. Counts are always exact: one block = one unit of data.
   */
  const FORM = {
    /** Loose blocks drifting around the island: "before the story starts". */
    swirl(n, o, s, seed) {
      const r = rng(seed),
        q = Array.from({ length: n }, () => [
          r() * 6.283,
          (o.r || 6.5) + r() * (o.spread || 7.5),
          r() * (o.h || 12.5) + 1.5,
          0.1 + r() * 0.16,
        ]);
      return {
        pos: (i, t, p) => {
          const a = q[i][0] + t * q[i][3];
          p.set(Math.cos(a) * q[i][1], q[i][2] + Math.sin(t * 0.6 + q[i][0] * 3) * 0.5, Math.sin(a) * q[i][1] * 0.8 - 1);
        },
        top: 15,
      };
    },
    /** Hidden below or above the island, for things that should fly in. */
    away(n, o, s, seed) {
      const r = rng(seed),
        y = o.y === undefined ? 34 : o.y;
      return {
        pos: Array.from({ length: n }, () => {
          const a = r() * 6.283,
            q = 12 + r() * 16;
          return v3(Math.cos(a) * q, y + r() * 14 * Math.sign(y), Math.sin(a) * q - 8);
        }),
        top: y,
      };
    },
    /** Column of w x d blocks per layer. Height is proportional to n. */
    stack(n, o, s) {
      const w = o.w || 3,
        d = o.d || w,
        sy = o.sy || s;
      return {
        pos: Array.from({ length: n }, (_, i) =>
          v3(
            ((i % w) - (w - 1) / 2) * (o.sx || s),
            (Math.floor(i / (w * d)) + 0.5) * sy,
            ((Math.floor(i / w) % d) - (d - 1) / 2) * (o.sz || s),
          ),
        ),
        top: Math.ceil(n / (w * d)) * sy,
      };
    },
    /** Brick wall, `deep` bricks thick. */
    wall(n, o, s) {
      const deep = o.deep || 2,
        W = o.w || Math.ceil(Math.sqrt((n / deep) * 2.1));
      const pos = Array.from({ length: n }, (_, i) => {
        const j = Math.floor(i / deep),
          y = Math.floor(j / W);
        return v3(((j % W) - (W - 1) / 2) * s * 1.02 + (y % 2 ? 0.25 : -0.25) * s, (y + 0.5) * s, -(i % deep) * s);
      });
      const top = Math.ceil(n / deep / W) * s,
        r = rng(5);
      return { pos, top, w: W * s, order: pos.map((p) => clamp(1 - p.y / top) * 0.5 + r() * 0.5) };
    },
    /** The number itself, spelled by exactly n blocks. Extra blocks make the glyphs deeper. */
    text(n, o, s) {
      const px = pixels(o.text),
        len = String(o.text).length * 6 - 1;
      let sub = 1;
      while (px.length * (sub + 1) * (sub + 1) <= n) sub++;
      const u = (o.width || 17) / (len * sub),
        pos = [];
      for (let z = 0; pos.length < n && z < 60; z++)
        for (const [x, y] of px)
          for (let a = 0; a < sub * sub && pos.length < n; a++)
            pos.push(v3((x * sub + (a % sub) - (len * sub) / 2 + 0.5) * u, (y * sub + ((a / sub) | 0) + 0.5) * u, -z * u));
      return { pos, scale: u / s, top: 7 * sub * u, short: n < px.length };
    },
    /** Breathing sphere: a value that is an estimate, a range, or still uncertain. */
    cloud(n, o, s, seed) {
      const r = rng(seed),
        R0 = o.r || 5,
        D = Array.from({ length: n }, (_, i) => {
          const y = 1 - (2 * (i + 0.5)) / n,
            q = Math.sqrt(1 - y * y),
            a = i * 2.39996;
          return [v3(Math.cos(a) * q, y, Math.sin(a) * q), Math.cbrt(0.1 + 0.9 * r()) * R0];
        }),
        amp = o.breathe === undefined ? 0.16 : o.breathe;
      return {
        pos: (i, t, p) => {
          p.copy(D[i][0]).multiplyScalar(D[i][1] * (1 + amp * Math.sin(t * 1.15) + 0.03 * Math.sin(t * 2.3 + i)));
          p.y += R0 * 1.45;
        },
        top: R0 * 2.6,
      };
    },
    /** Standing sheet of items, for photos, screens, tickets. */
    grid(n, o, s) {
      const c = o.cols || Math.ceil(Math.sqrt(n * 1.5)),
        gx = o.gap || s * 1.12,
        gy = o.gapY || gx,
        rows = Math.ceil(n / c);
      return {
        pos: Array.from({ length: n }, (_, i) => {
          const r = Math.floor(i / c),
            k = Math.min(c, n - r * c),
            x = (i % c) - (k - 1) / 2;
          return v3(x * gx, (r + 0.5) * gy, Math.abs(x) * (o.curve || 0));
        }),
        top: rows * gy,
        w: c * gx,
      };
    },
    /** Ring lying around the centre: cycles, seasons, shifts. */
    ring(n, o, s) {
      const R0 = o.r || 7,
        per = Math.max(1, Math.floor((6.283 * R0) / (s * 1.1)));
      return {
        pos: Array.from({ length: n }, (_, i) => {
          const a = ((i % per) / per) * 6.283,
            l = Math.floor(i / per);
          return v3(Math.cos(a) * R0, (l + 0.5) * s, Math.sin(a) * R0);
        }),
        top: Math.ceil(n / per) * s,
      };
    },
    /** Sculpture: shape(x,y,z) returns 0 for empty or a part number. Spare blocks become a plinth, so the count stays exact. */
    voxels(n, o, s) {
      const [X, Y, Z] = o.grid || [11, 14, 6],
        L = [],
        pad = [];
      for (let y = 0; y <= Y; y++)
        for (let x = -X; x <= X; x++)
          for (let z = -Z; z <= Z; z++) {
            const k = o.shape(x, y, z);
            if (k) L.push([x, y, z, k]);
          }
      const over = L.length - n;
      if (over > 0) L.length = n;
      const need = n - L.length;
      let lift = 0;
      if (need > 0) {
        const w = Math.max(5, Math.ceil(Math.sqrt(need * 1.7))),
          d = Math.ceil(need / w);
        lift = o.plinth === false ? 0 : 1;
        for (let i = 0; i < need; i++) pad.push([(i % w) - (w - 1) / 2, -1, Math.floor(i / w) - (d - 1) / 2, 0]);
      }
      const all = L.concat(pad);
      return {
        pos: all.map((q) => v3(q[0] * s, (q[1] + lift + 0.5) * s, q[2] * s)),
        part: all.map((q) => q[3]),
        top: (Y + 1 + lift) * s,
        over: Math.max(0, over),
        order: all.map((q) => clamp((q[1] + 1) / (Y + 1)) * 0.85 + (((q[0] * 7 + q[2] * 13) & 7) / 7) * 0.15),
      };
    },
    /** Escape hatch: fn(i, n) => [x, y, z]. */
    custom(n, o) {
      let top = 0;
      const pos = Array.from({ length: n }, (_, i) => {
        const q = o.fn(i, n);
        top = Math.max(top, q[1]);
        return v3(...q);
      });
      return { pos, top: top + 1 };
    },
  };

  /** n instanced blocks that fly between formations. Value v = formation index; fractions are in flight. */
  class Morph {
    constructor(geo, material, n, L, o = {}) {
      this.m = new THREE.InstancedMesh(geo, material, n);
      this.m.castShadow = o.shadow !== false;
      this.m.receiveShadow = true;
      this.m.frustumCulled = false;
      this.L = L;
      this.n = n;
      this.stag = o.stagger === undefined ? 1.2 : o.stagger;
      this.arc = o.arc === undefined ? 5 : o.arc;
      this.spin = o.spin === undefined ? 2 : o.spin;
      this.v = -1;
      this.dirty = true;
      const R = rng(o.seed || 7);
      this.rnd = Array.from({ length: n }, () => [R(), R(), R(), R()]);
      this.ax = this.rnd.map((q) => v3(q[0] - 0.5, q[1] - 0.5, q[2] - 0.5).normalize());
      this.sc = new Float32Array(n).fill(1);
      this.want = new Float32Array(n).fill(1);
      for (let i = 0; i < n; i++) this.m.setColorAt(i, L[0].color[i]);
    }
    at(k, i, t, p) {
      const l = this.L[k];
      return l.each(i, t, p);
    }
    update(v, t, dt) {
      const L = this.L,
        a = clamp(Math.floor(v), 0, L.length - 1),
        b = Math.min(a + 1, L.length - 1),
        f = v - a;
      let live = this.dirty || v !== this.v || L[a].live;
      if (!live)
        for (let i = 0; i < this.n; i++)
          if (Math.abs(this.sc[i] - this.want[i]) > 0.002) {
            live = true;
            break;
          }
      if (!live) return;
      const recolor = this.dirty || v !== this.v,
        K = 1 - Math.exp(-dt * 7),
        g = this.stag,
        od = L[b].order;
      this.v = v;
      this.dirty = false;
      for (let i = 0; i < this.n; i++) {
        const r = this.rnd[i],
          o = od && od[i] !== undefined ? od[i] : r[3],
          e = f <= 0 ? 0 : io(clamp(f * (1 + g) - o * g));
        let free = this.at(a, i, t, P) ? 1 - e : 0,
          s = L[a].scale[i];
        if (e > 0) {
          if (this.at(b, i, t, Q)) free = Math.max(free, e);
          const h = Math.sin(Math.PI * e) * this.arc * (0.5 + r[0]);
          P.lerp(Q, e);
          P.y += h;
          P.x += (r[1] - 0.5) * h * 0.9;
          P.z += (r[2] - 0.5) * h * 0.9;
          s = lerp(s, L[b].scale[i], e);
        }
        this.sc[i] += (this.want[i] - this.sc[i]) * K;
        Z.setFromAxisAngle(this.ax[i], e * Math.PI * 2 * Math.round(this.spin * (0.5 + r[1])) + free * (t * 0.5 + r[0] * 6));
        S.setScalar(Math.max(0.0001, this.sc[i] * s));
        M.compose(P, Z, S);
        this.m.setMatrixAt(i, M);
        if (recolor) this.m.setColorAt(i, CC.copy(L[a].color[i]).lerp(L[b].color[i], e));
      }
      this.m.instanceMatrix.needsUpdate = true;
      if (recolor) this.m.instanceColor.needsUpdate = true;
    }
  }
  const P = v3(),
    Q = v3(),
    S = v3(),
    Z = new THREE.Quaternion(),
    M = new THREE.Matrix4(),
    CC = new THREE.Color();

  /* ---------- Small models ---------- */
  function gear(r, teeth, th, color) {
    const s = new THREE.Shape(),
      N = teeth * 4;
    for (let i = 0; i <= N; i++) {
      const a = (i / N) * 6.2832,
        q = i % 4 === 1 || i % 4 === 2 ? r : r * 0.82;
      s[i ? 'lineTo' : 'moveTo'](Math.cos(a) * q, Math.sin(a) * q);
    }
    const h = new THREE.Path();
    h.absarc(0, 0, r * 0.28, 0, 6.2832, true);
    s.holes.push(h);
    if (r > 1.6)
      for (let i = 0; i < 5; i++) {
        const q = new THREE.Path(),
          a = (i / 5) * 6.2832;
        q.absarc(Math.cos(a) * r * 0.55, Math.sin(a) * r * 0.55, r * 0.14, 0, 6.2832, true);
        s.holes.push(q);
      }
    return mesh(
      new THREE.ExtrudeGeometry(s, {
        depth: th,
        bevelEnabled: true,
        bevelSize: 0.06,
        bevelThickness: 0.06,
        bevelSegments: 2,
        curveSegments: 20,
      }).translate(0, 0, -th / 2),
      mat(color, { roughness: 0.4 }),
    );
  }
  const figure = (() => {
    const b = new THREE.CapsuleGeometry(0.24, 0.42, 4, 10).translate(0, 0.45, 0),
      h = new THREE.SphereGeometry(0.21, 12, 9).translate(0, 1.13, 0);
    return merge([b, h]);
  })();
  let glowMap;
  function glow(color, size) {
    if (!glowMap) {
      const c = document.createElement('canvas');
      c.width = c.height = 128;
      const x = c.getContext('2d'),
        g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
      g.addColorStop(0, 'rgba(255,255,255,1)');
      g.addColorStop(0.25, 'rgba(255,255,255,.45)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      x.fillStyle = g;
      x.fillRect(0, 0, 128, 128);
      glowMap = new THREE.CanvasTexture(c);
    }
    const s = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: glowMap, color, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false }),
    );
    s.scale.setScalar(size);
    return s;
  }
  const glass = () =>
    new THREE.MeshPhysicalMaterial({
      color: '#ffffff',
      transparent: true,
      opacity: 0.2,
      roughness: 0.04,
      side: THREE.DoubleSide,
      depthWrite: false,
      envMapIntensity: 2.2,
      clearcoat: 1,
    });
  function balloon(c1, c2) {
    const pts = [];
    for (let i = 0; i <= 26; i++) {
      const a = i / 26;
      pts.push(new THREE.Vector2(Math.max(0.001, Math.sin(Math.PI * Math.pow(a, 0.78)) * 1.22 + (1 - a) * 0.28), a * 3.1));
    }
    const l = new THREE.LatheGeometry(pts, 40),
      g = l.toNonIndexed(),
      p = g.attributes.position,
      cs = new Float32Array(p.count * 3),
      A = new THREE.Color(c1),
      B = new THREE.Color(c2);
    for (let i = 0; i < p.count; i += 3) {
      const a = Math.atan2(p.getZ(i) + p.getZ(i + 1) + p.getZ(i + 2), p.getX(i) + p.getX(i + 1) + p.getX(i + 2)),
        c = Math.floor(((a + Math.PI) / 6.2832) * 10) % 2 ? A : B;
      for (let k = 0; k < 3; k++) c.toArray(cs, (i + k) * 3);
    }
    g.setAttribute('color', new THREE.BufferAttribute(cs, 3));
    const o = new THREE.Group();
    o.add(mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, side: THREE.DoubleSide }), 0, 1, 0));
    o.add(mesh(rbox(0.62, 0.46, 0.62), mat('#9A6233'), 0, 0.23, 0));
    for (const x of [-1, 1])
      for (const z of [-1, 1])
        o.add(mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.62, 5), mat('#3a3a3a'), x * 0.27, 0.74, z * 0.27, false));
    return o;
  }
  /** Glass bubble with a glowing core: a calmer riser than a balloon. */
  function bubble(c1, c2) {
    const o = new THREE.Group(),
      a = new THREE.Mesh(
        new THREE.SphereGeometry(1.35, 32, 24),
        new THREE.MeshPhysicalMaterial({
          color: c2,
          transparent: true,
          opacity: 0.34,
          roughness: 0.05,
          depthWrite: false,
          envMapIntensity: 1.8,
          clearcoat: 1,
        }),
      );
    a.position.y = 2;
    a.renderOrder = 3;
    o.add(
      mesh(new THREE.SphereGeometry(0.78, 28, 20), mat(c1, { roughness: 0.3, emissive: c1, emissiveIntensity: 0.25 }), 0, 2, 0),
      a,
      mesh(new THREE.CylinderGeometry(0.16, 0.3, 0.5, 12), mat(c1), 0, 0.4, 0),
    );
    return o;
  }
  function question(color) {
    const g = new THREE.Group(),
      m = mat(color, { roughness: 0.3 }),
      t = new THREE.TorusGeometry(0.8, 0.27, 16, 40, Math.PI * 1.42).rotateZ(-Math.PI * 0.42),
      e = new THREE.SphereGeometry(0.27, 16, 12),
      a = -Math.PI * 0.42,
      x = Math.cos(a) * 0.8,
      y = 2.5 + Math.sin(a) * 0.8;
    g.add(
      mesh(t, m, 0, 2.5, 0),
      mesh(e, m, -0.8, 2.5, 0),
      mesh(e, m, x, y, 0),
      mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3([v3(x, y, 0), v3(0.03, 1.5, 0), v3(0, 1.05, 0)]), 14, 0.27, 14), m),
      mesh(e, m, 0, 1.05, 0),
      mesh(new THREE.SphereGeometry(0.34, 20, 14), m, 0, 0.34, 0),
    );
    return g;
  }
  /** Bars whose length is the data: 'bar' | 'crystal' | 'pencil'. */
  function column(shape, h, color, pale) {
    const g = new THREE.Group(),
      tip = Math.min(0.8, h * 0.6),
      b = Math.max(0.02, h - tip);
    if (shape === 'pencil') {
      g.add(
        mesh(new THREE.CylinderGeometry(0.62, 0.62, b, 6), mat(color, { roughness: 0.4, flatShading: true }), 0, b / 2, 0),
        mesh(new THREE.CylinderGeometry(0.2, 0.62, tip * 0.68, 6), mat('#FFE0B5', { flatShading: true }), 0, b + tip * 0.34, 0),
        mesh(new THREE.CylinderGeometry(0.01, 0.2, tip * 0.32, 6), mat('#333'), 0, b + tip * 0.84, 0),
      );
    } else if (shape === 'crystal') {
      const m = mat(color, { roughness: 0.18, flatShading: true, emissive: color, emissiveIntensity: 0.16 });
      g.add(
        mesh(new THREE.CylinderGeometry(0.68, 0.5, b, 6), m, 0, b / 2, 0),
        mesh(new THREE.ConeGeometry(0.68, tip, 6), m, 0, b + tip / 2, 0),
      );
    } else {
      g.add(
        mesh(rbox(1.35, Math.max(0.06, h), 1.35, Math.min(0.16, h * 0.3), 3), mat(color, { roughness: 0.4 }), 0, h / 2, 0),
        mesh(rbox(1.7, 0.24, 1.7, 0.08), mat(pale), 0, 0.1, 0),
      );
    }
    return g;
  }

  /* ---------- Scenery ---------- */
  const FLORA = {
    trees: {
      cols: ['#9CCB5A', '#86BF4B', '#B9D86B', '#F2B04A', '#7FC3A0'],
      geo: () =>
        merge([
          paint(new THREE.CylinderGeometry(0.12, 0.17, 1, 7).translate(0, 0.5, 0), '#A8683A'),
          paint(new THREE.IcosahedronGeometry(0.85, 3).translate(0, 1.65, 0), '#fff'),
        ]),
    },
    pines: {
      cols: ['#4E9A78', '#3F8468', '#6BB08C', '#87C2A0'],
      geo: () =>
        merge([
          paint(new THREE.CylinderGeometry(0.12, 0.16, 0.7, 7).translate(0, 0.35, 0), '#8A6142'),
          ...[0, 1, 2].map((i) => paint(new THREE.ConeGeometry(0.85 - i * 0.2, 1.1, 9).translate(0, 1.05 + i * 0.62, 0), '#fff')),
        ]),
    },
    crystals: {
      cols: ['#A9C8FF', '#C9B6FF', '#8FE3E0', '#FFC4DD'],
      geo: () =>
        merge(
          [
            [0, 0, 2.4, 0.42, 0],
            [0.5, 0.1, 1.5, 0.3, 0.35],
            [-0.45, 0.15, 1.3, 0.28, -0.4],
          ].map(([x, z, h, r, t]) =>
            paint(
              new THREE.CylinderGeometry(0.02, r, h, 6)
                .translate(0, h / 2, 0)
                .rotateZ(-t)
                .translate(x, 0, z),
              '#fff',
            ),
          ),
        ),
    },
    coral: {
      cols: ['#FF7E6B', '#FFB36B', '#F25C8A', '#B98CF0', '#FFD36B'],
      geo: () => {
        const L = [],
          r = rng(3),
          go = (x, y, z, a, b, l, w, d) => {
            const e = v3(Math.sin(a) * Math.cos(b), Math.cos(a), Math.sin(a) * Math.sin(b)),
              c = new THREE.CylinderGeometry(w * 0.8, w, l, 7).translate(0, l / 2, 0),
              q = new THREE.Quaternion().setFromUnitVectors(v3(0, 1, 0), e);
            c.applyQuaternion(q).translate(x, y, z);
            L.push(paint(c, '#fff'));
            const X = x + e.x * l,
              Y = y + e.y * l,
              Zz = z + e.z * l;
            L.push(paint(new THREE.SphereGeometry(w * 0.95, 8, 6).translate(X, Y, Zz), '#fff'));
            if (d) for (let i = 0; i < 3; i++) go(X, Y, Zz, 0.3 + r() * 0.55, i * 2.1 + r(), l * 0.72, w * 0.74, d - 1);
          };
        go(0, 0, 0, 0, 0, 0.7, 0.2, 2);
        return merge(L);
      },
    },
    kelp: {
      cols: ['#3E9E7A', '#62B77F', '#2F8573', '#8CC46A'],
      geo: () => {
        const L = [];
        for (let k = 0; k < 3; k++) {
          const c = new THREE.CatmullRomCurve3(
            [0, 1, 2, 3, 4].map((i) =>
              v3(k * 0.4 - 0.4 + Math.sin(i * 1.3 + k * 2) * 0.28, i * (0.75 + k * 0.12), Math.cos(i * 1.1 + k) * 0.2),
            ),
          );
          L.push(paint(new THREE.TubeGeometry(c, 14, 0.1, 6).scale(1, 1, 0.6), '#fff'));
          for (let i = 1; i < 6; i++) {
            const p = c.getPoint(i / 6);
            L.push(
              paint(
                new THREE.SphereGeometry(0.2, 7, 5)
                  .scale(1.7, 0.55, 0.5)
                  .rotateZ(i % 2 ? 0.6 : -0.6)
                  .translate(p.x + (i % 2 ? 0.28 : -0.28), p.y, p.z),
                '#fff',
              ),
            );
          }
        }
        return merge(L);
      },
    },
  };
  const swimmer = (kind) =>
    kind === 'birds'
      ? merge([
          new THREE.SphereGeometry(0.2, 8, 6).scale(2.1, 0.8, 0.8),
          new THREE.ConeGeometry(0.5, 1.7, 3)
            .rotateX(Math.PI / 2)
            .scale(0.6, 0.12, 1)
            .translate(0, 0.1, 0.7),
          new THREE.ConeGeometry(0.5, 1.7, 3)
            .rotateX(-Math.PI / 2)
            .scale(0.6, 0.12, 1)
            .translate(0, 0.1, -0.7),
        ])
      : merge([
          new THREE.SphereGeometry(0.42, 12, 9).scale(1.7, 0.85, 0.42),
          new THREE.ConeGeometry(0.4, 0.7, 4)
            .rotateZ(-Math.PI / 2)
            .scale(1, 1.2, 0.25)
            .translate(-0.85, 0, 0),
        ]);

  /* ---------- Guides: the character that leads the audience. Return { group, height, update(t, dt, speed, cheer) } ---------- */
  const GUIDE = {
    rover(c) {
      const g = new THREE.Group(),
        b = new THREE.Group(),
        wheels = [];
      g.add(b);
      for (const x of [-0.95, 0.95])
        for (const z of [-0.62, 0.62]) {
          const w = mesh(new THREE.CylinderGeometry(0.42, 0.42, 0.36, 22).rotateZ(Math.PI / 2), mat(c.ink, { roughness: 0.6 }), x, 0.42, z),
            h = mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.4, 6).rotateZ(Math.PI / 2), mat(c.c4), 0, 0, 0);
          w.add(h);
          g.add(w);
          wheels.push(w);
        }
      b.add(
        mesh(rbox(1.7, 0.75, 1.7, 0.2, 4), mat(c.primary, { roughness: 0.35 }), 0, 0.85, 0),
        mesh(new THREE.CylinderGeometry(0.2, 0.26, 0.4, 14), mat('#B8BEC8', { metalness: 0.5, roughness: 0.3 }), 0, 1.4, 0),
      );
      const head = new THREE.Group();
      head.position.y = 2.1;
      b.add(head);
      head.add(
        mesh(rbox(1.75, 1.2, 1.1, 0.32, 5), mat('#ffffff', { roughness: 0.25 })),
        mesh(rbox(1.4, 0.82, 0.14, 0.22, 4), mat('#1F2A37', { roughness: 0.15 }), 0, 0, 0.52),
      );
      const eyes = new THREE.Group();
      eyes.position.z = 0.61;
      head.add(eyes);
      [-0.33, 0.33].forEach((x) => {
        const e = mesh(new THREE.SphereGeometry(0.15, 16, 12), new THREE.MeshBasicMaterial({ color: '#9FF0FF' }), x, 0.04, 0, false);
        e.scale.z = 0.3;
        eyes.add(e);
      });
      head.add(
        mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.5, 6), mat('#8a919c'), 0.5, 0.8, 0),
        mesh(new THREE.SphereGeometry(0.13, 14, 10), mat(c.c4, { emissive: c.c4, emissiveIntensity: 0.5 }), 0.5, 1.1, 0),
      );
      const arm = (s) => {
          const a = new THREE.Group();
          a.position.set(s * 0.95, 1.05, 0);
          a.add(
            mesh(new THREE.CapsuleGeometry(0.1, 0.7, 4, 10).translate(0, -0.4, 0), mat('#ffffff')),
            mesh(new THREE.SphereGeometry(0.19, 14, 10), mat(c.primary), 0, -0.88, 0),
          );
          b.add(a);
          return a;
        },
        L = arm(-1),
        R = arm(1);
      return {
        group: g,
        height: 3.4,
        update(t, dt, sp, cheer) {
          b.position.y =
            Math.abs(Math.sin(t * 2.4)) * 0.05 + sp * Math.abs(Math.sin(t * 9)) * 0.08 + cheer * Math.abs(Math.sin(t * 5)) * 0.5;
          head.rotation.z = Math.sin(t * 1.3) * 0.06;
          eyes.scale.y = t % 3.9 < 0.13 ? 0.1 : 1;
          R.rotation.z = 2.5 + Math.sin(t * (cheer > 0.5 ? 9 : 3.2)) * 0.24;
          L.rotation.z = -0.35 - cheer * 2.1;
          wheels.forEach((w) => (w.rotation.x += sp * dt * 9));
        },
      };
    },
    sub(c) {
      const g = new THREE.Group(),
        b = new THREE.Group();
      b.position.y = 2.1;
      g.add(b);
      const hull = mesh(new THREE.SphereGeometry(1.25, 36, 26), mat(c.primary, { roughness: 0.28 }));
      hull.scale.set(1, 0.95, 1.35);
      b.add(hull);
      const band = mesh(new THREE.TorusGeometry(1.22, 0.11, 10, 44), mat('#ffffff', { roughness: 0.3 }), 0, 0, -0.35);
      band.scale.y = 0.96;
      b.add(band);
      const face = new THREE.Group();
      face.position.z = 1.18;
      b.add(face);
      face.add(mesh(new THREE.TorusGeometry(0.72, 0.13, 14, 40), mat(c.c4, { roughness: 0.3 }), 0, 0.08, 0.1));
      const gl = mesh(new THREE.SphereGeometry(0.72, 28, 18), mat('#EAF9FF', { roughness: 0.08 }), 0, 0.08, 0, false);
      gl.scale.z = 0.42;
      face.add(gl);
      const eyes = new THREE.Group();
      eyes.position.set(0, 0.12, 0.27);
      face.add(eyes);
      [-0.25, 0.25].forEach((x) => {
        const e = mesh(new THREE.SphereGeometry(0.13, 14, 10), mat('#14303D', { roughness: 0.2 }), x, 0, 0, false),
          w = mesh(new THREE.SphereGeometry(0.04, 8, 6), new THREE.MeshBasicMaterial({ color: '#fff' }), x + 0.05, 0.05, 0.11, false);
        e.scale.set(1, 1.2, 0.6);
        eyes.add(e, w);
      });
      const sm = mesh(new THREE.TorusGeometry(0.2, 0.035, 8, 20, Math.PI).rotateZ(Math.PI), mat('#14303D'), 0, -0.12, 0.31, false);
      face.add(sm);
      b.add(
        mesh(rbox(0.8, 0.6, 0.95, 0.22, 4), mat(c.primaryAlt), 0, 1.25, -0.1),
        mesh(new THREE.CylinderGeometry(0.08, 0.08, 0.7, 10), mat('#ffffff'), 0.12, 1.8, -0.1),
        mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.42, 12).rotateX(Math.PI / 2), mat('#ffffff'), 0.12, 2.12, 0.02),
      );
      const prop = new THREE.Group();
      prop.position.z = -1.85;
      b.add(prop);
      prop.add(mesh(new THREE.SphereGeometry(0.16, 12, 8), mat('#ffffff')));
      for (let i = 0; i < 3; i++) {
        const q = mesh(rbox(0.24, 0.75, 0.08, 0.04), mat(c.c4), 0, 0.42, 0),
          h = new THREE.Group();
        q.rotation.y = 0.5;
        h.rotation.z = i * 2.094;
        h.add(q);
        prop.add(h);
      }
      const fin = (s) => {
          const f = mesh(rbox(0.85, 0.12, 0.6, 0.05), mat(c.c4), s * 0.42, 0, 0),
            h = new THREE.Group();
          h.position.set(s * 1.12, -0.25, -0.1);
          h.add(f);
          b.add(h);
          return h;
        },
        L = fin(-1),
        R = fin(1);
      return {
        group: g,
        height: 4,
        update(t, dt, sp, cheer) {
          b.position.y = 2.1 + Math.sin(t * 1.5) * 0.16 + cheer * Math.abs(Math.sin(t * 4)) * 0.8;
          b.rotation.z = Math.sin(t * 1.1) * 0.05;
          b.rotation.x = sp * 0.12;
          prop.rotation.z += dt * (3 + sp * 16);
          eyes.scale.y = t % 4.1 < 0.13 ? 0.1 : 1;
          R.rotation.z = 0.35 + Math.sin(t * (cheer > 0.5 ? 10 : 3.4)) * 0.45;
          L.rotation.z = -0.1 - Math.sin(t * 3.4) * 0.2;
        },
      };
    },
  };

  /* ---------- Landmarks: one large object visible from every island, so the audience always knows where they are ---------- */
  const LANDMARK = {
    orrery(c) {
      const g = new THREE.Group(),
        core = mesh(
          new THREE.SphereGeometry(7, 48, 32),
          mat(c.primary, { roughness: 0.35, emissive: c.primaryAlt, emissiveIntensity: 0.3 }),
          0,
          0,
          0,
          false,
        ),
        orbs = [];
      g.add(core);
      [
        [14, 1.9, c.c1, 0.3, 0.2],
        [20, 2.6, c.c2, 0.2, -0.35],
        [27, 1.7, c.c3, 0.14, 0.5],
        [33, 3, c.c4, 0.1, -0.15],
      ].forEach(([r, s, k, sp, tl], i) => {
        const q = new THREE.Group(),
          h = new THREE.Group(),
          p = mesh(new THREE.SphereGeometry(s, 32, 24), mat(k, { roughness: 0.35 }), r, 0, 0, false);
        q.rotation.set(tl, 0, tl * 0.7);
        q.add(mesh(new THREE.TorusGeometry(r, 0.11, 8, 120).rotateX(Math.PI / 2), mat('#fff', { roughness: 0.3 }), 0, 0, 0, false));
        h.add(p);
        q.add(h);
        g.add(q);
        orbs.push([h, sp, i * 2]);
      });
      return {
        group: g,
        update(t) {
          orbs.forEach(([h, s, o]) => (h.rotation.y = o + t * s));
        },
      };
    },
    jelly(c) {
      const g = new THREE.Group(),
        pts = [];
      for (let i = 0; i <= 20; i++) {
        const a = (i / 20) * Math.PI * 0.56;
        pts.push(new THREE.Vector2(Math.sin(a) * 9, Math.cos(a) * 7.5));
      }
      const bell = new THREE.Mesh(
          new THREE.LatheGeometry(pts, 60),
          new THREE.MeshPhysicalMaterial({
            color: c.primary,
            transparent: true,
            opacity: 0.72,
            roughness: 0.15,
            side: THREE.DoubleSide,
            emissive: c.primary,
            emissiveIntensity: 0.25,
            depthWrite: false,
          }),
        ),
        core = mesh(new THREE.SphereGeometry(3.4, 32, 22), mat(c.c4, { emissive: c.c4, emissiveIntensity: 0.5 }), 0, 2.4, 0, false),
        T = [];
      g.add(core, bell);
      for (let k = 0; k < 14; k++) {
        const a = (k / 14) * 6.283,
          r = k % 2 ? 7.4 : 4.2,
          L = k % 2 ? 17 : 23,
          cv = new THREE.CatmullRomCurve3(
            [0, 1, 2, 3, 4, 5].map((i) => v3(Math.sin(i * 1.4 + k) * 0.9, (-i / 5) * L, Math.cos(i * 1.2 + k) * 0.9)),
          ),
          m = mesh(
            new THREE.TubeGeometry(cv, 26, k % 2 ? 0.16 : 0.34, 7),
            mat(k % 2 ? c.pale : c.primaryAlt, { roughness: 0.4 }),
            Math.cos(a) * r,
            -1,
            Math.sin(a) * r,
            false,
          );
        g.add(m);
        T.push(m);
      }
      return {
        group: g,
        update(t) {
          const s = Math.sin(t * 0.9);
          bell.scale.set(1 + s * 0.05, 1 - s * 0.07, 1 + s * 0.05);
          g.position.y += Math.cos(t * 0.9) * 0.006;
          T.forEach((m, k) => {
            m.rotation.z = Math.sin(t * 0.7 + k) * 0.1;
            m.rotation.x = Math.cos(t * 0.6 + k) * 0.1;
          });
        },
      };
    },
    beacon(c) {
      const g = new THREE.Group();
      g.position.y = -30;
      [0, 1, 2, 3, 4].forEach((i) =>
        g.add(
          mesh(new THREE.CylinderGeometry(4.2 - i * 0.45, 4.6 - i * 0.45, 8, 32), mat(i % 2 ? '#ffffff' : c.primary), 0, i * 8, 0, false),
        ),
      );
      const lamp = mesh(new THREE.SphereGeometry(2.6, 28, 20), mat(c.c4, { emissive: c.c4, emissiveIntensity: 0.8 }), 0, 38.5, 0, false),
        beam = new THREE.Group();
      beam.position.y = 38.5;
      [0, Math.PI].forEach((a) => {
        const q = new THREE.Mesh(
          new THREE.ConeGeometry(7, 60, 28, 1, true).rotateZ(Math.PI / 2).translate(-30, 0, 0),
          new THREE.MeshBasicMaterial({
            color: c.c4,
            transparent: true,
            opacity: 0.1,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            side: THREE.DoubleSide,
            fog: false,
          }),
        );
        q.rotation.y = a;
        beam.add(q);
      });
      g.add(lamp, beam, mesh(new THREE.ConeGeometry(4, 4, 32), mat(c.primaryAlt), 0, 43, 0, false));
      const w = new THREE.Group();
      w.add(g);
      return {
        group: w,
        update(t) {
          beam.rotation.y = t * 0.5;
        },
      };
    },
    none() {
      return { group: new THREE.Group(), update() {} };
    },
  };

  W3D.kit = {
    THREE,
    clamp,
    lerp,
    io,
    out,
    back,
    rng,
    v3,
    mat,
    pick,
    paint,
    merge,
    mesh,
    rbox,
    island,
    FORM,
    Morph,
    pixels,
    gear,
    figure,
    glow,
    glass,
    balloon,
    bubble,
    question,
    column,
    FLORA,
    swimmer,
    GUIDE,
    LANDMARK,
  };
})();
