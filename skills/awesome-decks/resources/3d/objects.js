/* Awesome Decks 3D: data-as-objects library. Each type turns numbers into something physical.
   Factory: (options, ctx) => { group, subs?, start?, update(get, t, dt), anchors }.
   `get()` reads the object's main channel, `get('name')` a sub-channel (written "id.name" in story.js). */
(function () {
  'use strict';
  const W3D = window.W3D,
    K = W3D.kit,
    THREE = K.THREE,
    { clamp, lerp, io, out, back, rng, v3, mat, pick, merge, mesh, rbox, FORM, Morph } = K;
  const o3 = new THREE.Object3D(),
    A = new THREE.Color(),
    B = new THREE.Color(),
    small = (x) => Math.max(0.001, x);
  const num = (x) => (typeof x === 'number' ? x.toLocaleString('en-US') : x);
  const label = (v, name) => `<b>${num(v)}</b>${name ? `<span>${name}</span>` : ''}`;

  function formation(def, n, size, seed, prev, c, id) {
    const s = Array.isArray(size) ? size[0] : size,
      parts = def.parts || [def],
      L = { scale: new Float32Array(n).fill(1), color: [], order: [], live: false, labels: [], parts: [] },
      map = [];
    let i0 = 0;
    parts.forEach((p, k) => {
      const m = p.n === undefined ? n - i0 : p.n,
        f = (
          FORM[p.type] ||
          (() => {
            throw new Error(`Object "${id}": unknown formation "${p.type}". Use: ${Object.keys(FORM).join(', ')}`);
          })
        )(m, p, s, seed + k * 3),
        at = p.at || [0, 0, 0],
        live = typeof f.pos === 'function',
        sc = (f.scale || 1) * (p.scale || 1);
      if (f.short) console.warn(`Object "${id}": ${m} blocks are too few to spell "${p.text}"`);
      if (f.over) console.warn(`Object "${id}": the sculpture has ${f.over} more voxels than n; shrink the shape or it will be cut off`);
      if (live) L.live = true;
      const pcol = p.colors ? (j) => p.colors[f.part[j] % p.colors.length] : p.color ? (j) => pick(p.color, j) : null;
      for (let j = 0; j < m; j++) {
        const i = i0 + j;
        map[i] = [f, j, at, live];
        L.scale[i] = sc;
        L.color[i] = pcol ? new THREE.Color(pcol(j)) : prev ? prev.color[i].clone() : new THREE.Color(pick([c.primary, c.primaryAlt], j));
        if (f.order) L.order[i] = f.order[j];
      }
      L.parts.push({ from: i0, n: m, keep: p.keep });
      const la = p.labelAt || [at[0], at[1] + (f.top || 6) + (p.gapY === undefined ? 1.1 : p.gapY), at[2]];
      if (p.label !== undefined) L.labels.push({ key: p.key || `${k}`, at: la, html: p.label, cls: p.cls || '' });
      i0 += m;
    });
    if (i0 !== n)
      throw new Error(`Object "${id}": the parts of a formation add up to ${i0}, but n is ${n}. One block must equal one unit.`);
    L.each = (i, t, p) => {
      const [f, j, at, live] = map[i];
      if (live) f.pos(j, t, p);
      else p.copy(f.pos[j]);
      p.x += at[0];
      p.y += at[1];
      p.z += at[2];
      return live;
    };
    return L;
  }

  const ICON = {
    gears(c) {
      const g = new THREE.Group(),
        a = K.gear(1.9, 14, 0.7, c.primary),
        b = K.gear(1.35, 10, 0.7, c.c1);
      a.position.set(-0.9, 2.1, 0);
      b.position.set(2.05, 3.35, 0);
      g.add(a, b, mesh(rbox(5, 0.6, 1.8, 0.15), mat(c.wood), 0.3, 0.3, 0));
      return [
        g,
        (t) => {
          a.rotation.z = t * 0.5;
          b.rotation.z = -t * 0.7;
        },
      ];
    },
    bulb(c) {
      const g = new THREE.Group(),
        m = mat('#FFF3C4', { roughness: 0.1, emissive: c.c4, emissiveIntensity: 0.8 }),
        gl = K.glow(c.c4, 9);
      gl.position.y = 3.3;
      gl.material.opacity = 0.28;
      g.add(
        mesh(new THREE.SphereGeometry(1.55, 36, 24), m, 0, 3.3, 0),
        mesh(new THREE.CylinderGeometry(0.75, 0.62, 1.3, 24), mat('#B8BEC8', { metalness: 0.6, roughness: 0.3 }), 0, 1.35, 0),
        mesh(new THREE.CylinderGeometry(1.3, 1.5, 0.7, 32), mat(c.primary), 0, 0.35, 0),
        gl,
      );
      return [g, (t) => (m.emissiveIntensity = 0.8 + Math.sin(t * 2) * 0.12)];
    },
    heart(c) {
      const s = new THREE.Shape();
      s.moveTo(0, -1.5);
      s.bezierCurveTo(-2.6, 0.2, -1.7, 2, 0, 0.85);
      s.bezierCurveTo(1.7, 2, 2.6, 0.2, 0, -1.5);
      const g = new THREE.Group(),
        h = mesh(
          new THREE.ExtrudeGeometry(s, {
            depth: 0.7,
            bevelEnabled: true,
            bevelSize: 0.16,
            bevelThickness: 0.16,
            bevelSegments: 5,
            curveSegments: 24,
          }).translate(0, 0, -0.35),
          mat(c.c3, { roughness: 0.28 }),
          0,
          3.1,
          0,
        );
      g.add(h, mesh(new THREE.CylinderGeometry(1.4, 1.6, 0.7, 32), mat(c.paper), 0, 0.35, 0));
      return [
        g,
        (t) => {
          h.rotation.y = Math.sin(t * 0.8) * 0.5;
          h.scale.setScalar(1 + Math.pow(Math.max(0, Math.sin(t * 3)), 8) * 0.1);
        },
      ];
    },
    steps(c) {
      const g = new THREE.Group();
      [
        [-2.1, 3, c.primary],
        [0, 2.1, c.primaryAlt],
        [2.1, 1.2, c.pale],
      ].forEach(([x, h, k]) => g.add(mesh(rbox(1.95, h, 1.95, 0.16, 3), mat(k), x, h / 2, 0)));
      const s = mesh(
        new THREE.OctahedronGeometry(0.75),
        mat(c.c4, { roughness: 0.2, emissive: c.c4, emissiveIntensity: 0.3 }),
        -2.1,
        4.2,
        0,
      );
      g.add(s);
      return [
        g,
        (t) => {
          s.rotation.y = t;
          s.position.y = 4.2 + Math.sin(t * 2) * 0.15;
        },
      ];
    },
    house(c) {
      const g = new THREE.Group(),
        r = new THREE.Shape();
      r.moveTo(-2.7, 0);
      r.lineTo(0, 1.8);
      r.lineTo(2.7, 0);
      r.closePath();
      g.add(
        mesh(rbox(4.6, 2.5, 3, 0.08), mat(c.paper), 0, 1.25, 0),
        mesh(
          new THREE.ExtrudeGeometry(r, { depth: 3.5, bevelEnabled: true, bevelSize: 0.08, bevelThickness: 0.08 }).translate(0, 2.5, -1.75),
          mat(c.primary),
        ),
        mesh(rbox(1.05, 1.7, 0.15, 0.06), mat(c.c1), 0, 0.87, 1.52),
      );
      [-1.45, 1.45].forEach((x) =>
        g.add(mesh(rbox(0.9, 0.9, 0.12, 0.05), mat('#CFEBFF', { emissive: '#FFD889', emissiveIntensity: 0.25 }), x, 1.4, 1.52)),
      );
      return [g];
    },
    shield(c) {
      const s = new THREE.Shape();
      s.moveTo(0, 2.1);
      s.quadraticCurveTo(1, 1.7, 1.9, 1.65);
      s.quadraticCurveTo(2, -0.9, 0, -2.1);
      s.quadraticCurveTo(-2, -0.9, -1.9, 1.65);
      s.quadraticCurveTo(-1, 1.7, 0, 2.1);
      const g = new THREE.Group(),
        h = new THREE.Group(),
        k = new THREE.Shape();
      k.moveTo(-0.95, 0.1);
      k.lineTo(-0.62, 0.42);
      k.lineTo(-0.2, 0);
      k.lineTo(0.72, 0.95);
      k.lineTo(1.05, 0.62);
      k.lineTo(-0.2, -0.68);
      k.closePath();
      h.position.y = 3;
      h.add(
        mesh(
          new THREE.ExtrudeGeometry(s, {
            depth: 0.5,
            bevelEnabled: true,
            bevelSize: 0.14,
            bevelThickness: 0.14,
            bevelSegments: 4,
          }).translate(0, 0, -0.25),
          mat(c.c1, { roughness: 0.3 }),
        ),
        mesh(new THREE.ExtrudeGeometry(k, { depth: 0.2, bevelEnabled: false }).translate(0, 0, 0.4), mat('#ffffff')),
      );
      g.add(h, mesh(new THREE.CylinderGeometry(1.4, 1.6, 0.7, 32), mat(c.paper), 0, 0.35, 0));
      return [g, (t) => (h.rotation.y = Math.sin(t * 0.8) * 0.45)];
    },
    flag(c) {
      const g = new THREE.Group(),
        pg = new THREE.PlaneGeometry(3.2, 2, 20, 8).translate(1.6, 0, 0),
        b = pg.attributes.position.array.slice(),
        f = mesh(pg, mat(c.primary, { side: THREE.DoubleSide }), -1, 4.4, 0);
      g.add(
        f,
        mesh(new THREE.CylinderGeometry(0.1, 0.12, 5.4, 12), mat('#ffffff'), -1, 2.7, 0),
        mesh(new THREE.CylinderGeometry(1.2, 1.5, 0.5, 32), mat(c.wood), -1, 0.25, 0),
      );
      return [
        g,
        (t) => {
          const p = pg.attributes.position;
          for (let i = 0; i < p.count; i++) p.setZ(i, Math.sin(b[i * 3] * 2 - t * 4) * 0.16 * b[i * 3]);
          p.needsUpdate = true;
          pg.computeVertexNormals();
        },
      ];
    },
    people(c) {
      const g = new THREE.Group(),
        L = [
          [-1.5, 0, 2.1, c.c1],
          [0, 0.5, 2.7, c.primary],
          [1.5, 0, 2.1, c.c2],
        ].map(([x, z, s, k]) => {
          const m = mesh(K.figure, mat(k), x, 0.5, z);
          m.scale.setScalar(s);
          g.add(m);
          return m;
        });
      g.add(mesh(new THREE.CylinderGeometry(2.7, 2.9, 0.5, 40), mat(c.paper), 0, 0.25, 0));
      return [g, (t) => L.forEach((m, i) => (m.position.y = 0.5 + Math.abs(Math.sin(t * 2 + i)) * 0.22))];
    },
  };

  const OBJ = {
    /** Exact count that re-forms: wall, towers, sculpture, the number itself, a breathing cloud. Channel = formation index. */
    blocks(o, x) {
      const { c } = x,
        s = o.size || 0.72,
        L = [],
        geo = o.geometry
          ? o.geometry(K)
          : Array.isArray(s)
            ? rbox(s[0], s[1], s[2], Math.min(...s) * 0.3, 1)
            : rbox(s * 0.97, s * 0.97, s * 0.97, s * 0.07, 1);
      o.formations.forEach((f, k) => L.push(formation(f, o.n, s, (o.seed || 11) + k, L[k - 1], c, o.id)));
      const m = new Morph(geo, new THREE.MeshStandardMaterial({ roughness: o.roughness || 0.5 }), o.n, L, o),
        group = new THREE.Group(),
        anchors = {};
      group.add(m.m);
      let kept = 1;
      const hideAt = o.hideAt === undefined && o.formations[0].type === 'away' ? 0 : o.hideAt;
      L.forEach((l, k) => l.labels.forEach((q) => (anchors[`${k}.${q.key}`] = { f: (p) => p.set(...q.at), html: q.html, cls: q.cls })));
      return {
        group,
        anchors,
        count: o.n,
        update(get, t, dt) {
          const v = get(),
            f = x.keep[o.id] === undefined ? 1 : x.keep[o.id];
          if (f !== kept) {
            kept = f;
            const l = L[Math.round(v)];
            l.parts.forEach((p) => {
              for (let j = 0; j < p.n; j++)
                m.want[p.from + j] = p.keep === false || f >= 1 || Math.floor((j + 1) * f + 1e-9) > Math.floor(j * f + 1e-9) ? 1 : 0;
            });
          }
          if (hideAt !== undefined) m.m.visible = Math.abs(v - hideAt) > 0.001;
          m.update(v, t, dt);
        },
      };
    },
    /** People as figures; `lit` of them light up. Channel 0..1 = how many of the lit ones are on. */
    crowd(o, x) {
      const { c } = x,
        n = o.n,
        lit = o.lit || 0,
        r = rng(21),
        ps = [],
        off = new THREE.Color(o.color || c.dim),
        on = new THREE.Color(o.litColor || c.c4),
        g = new THREE.Group();
      for (let row = 0; ps.length < n; row++) {
        const rad = 5.2 + row * 1.42,
          k = Math.max(2, Math.floor((rad * 2.5) / 1.12));
        for (let i = 0; i < k && ps.length < n; i++) {
          const a = Math.PI / 2 + (i / (k - 1) - 0.5) * 2.7;
          ps.push(v3(Math.cos(a) * rad * 1.08, 0, Math.sin(a) * rad - 5.4));
        }
      }
      const m = new THREE.InstancedMesh(o.geometry ? o.geometry(K) : K.figure, new THREE.MeshStandardMaterial({ roughness: 0.5 }), n);
      m.castShadow = true;
      m.frustumCulled = false;
      const rank = [];
      ps.map((_, i) => i)
        .sort((a, b) => ps[a].length() - ps[b].length() + (r() - 0.5) * 9)
        .forEach((q, i) => (rank[q] = i));
      ps.forEach((p, i) => {
        o3.position.copy(p);
        o3.rotation.set(0, Math.atan2(-p.x, -8 - p.z), 0);
        o3.scale.setScalar(1.05 + (i % 7) * 0.02);
        o3.updateMatrix();
        m.setMatrixAt(i, o3.matrix);
        m.setColorAt(i, off);
      });
      g.add(m);
      const pg = new THREE.BufferGeometry();
      pg.setAttribute(
        'position',
        new THREE.Float32BufferAttribute(
          ps.flatMap((p) => [p.x, 1.25, p.z]),
          3,
        ),
      );
      pg.setAttribute('a', new THREE.Float32BufferAttribute(new Float32Array(n), 1));
      const gl = new THREE.Color(o.glow || c.glow),
        u = { k: { value: 0.5 }, h: x.pointScale, c: { value: gl } };
      const pt = new THREE.Points(
        pg,
        new THREE.ShaderMaterial({
          transparent: true,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
          uniforms: u,
          vertexShader:
            'attribute float a;varying float v;uniform float h;void main(){v=a;vec4 p=modelViewMatrix*vec4(position,1.);gl_Position=projectionMatrix*p;gl_PointSize=a*h*4.2/-p.z;}',
          fragmentShader:
            'varying float v;uniform float k;uniform vec3 c;void main(){float d=length(gl_PointCoord-.5)*2.;if(d>1.)discard;gl_FragColor=vec4(c*pow(1.-d,2.4)*k*v,1.);}',
        }),
      );
      pt.frustumCulled = false;
      g.add(pt);
      let last = -1;
      return {
        group: g,
        anchors: { all: { f: (p) => p.set(0, 3.4, -6), html: o.label || '' } },
        count: n,
        update(get, t) {
          const k = get() * lit;
          u.k.value = 0.22 + x.dark() * 0.24 + Math.sin(t * 1.4) * 0.03;
          if (k === last) return;
          last = k;
          for (let i = 0; i < n; i++) {
            const q = rank[i] < lit ? clamp(((k - rank[i]) / Math.min(5, lit)) * 1) : 0;
            m.setColorAt(i, A.copy(off).lerp(on, k >= lit && rank[i] < lit ? 1 : q));
            pg.attributes.a.setX(i, k >= lit && rank[i] < lit ? 1 : q);
          }
          m.instanceColor.needsUpdate = true;
          pg.attributes.a.needsUpdate = true;
        },
      };
    },
    /** Glass tubes filled to value. series = [[...], [...]] lets the presenter switch metric. Channel 0..1 = fill. */
    tubes(o, x) {
      const { c } = x,
        S = Array.isArray(o.series[0]) ? o.series : [o.series],
        n = S[0].length,
        H = 11,
        gap = Math.min(4.8, 20 / n),
        X = (i) => (i - (n - 1) / 2) * gap,
        rt = Math.min(1.45, gap * 0.3),
        g = new THREE.Group(),
        W = gap * n + 1.6,
        T = [],
        anchors = {};
      g.add(mesh(rbox(W, 0.7, 4.2, 0.2, 3), mat(c.wood), 0, 0.35, -4), mesh(rbox(W, 0.5, 4.2, 0.2, 3), mat(c.wood), 0, 8.2, -4));
      [-1, 1].forEach((s) => g.add(mesh(rbox(0.6, 8.4, 3.6, 0.16), mat(c.wood), s * (W / 2 - 0.3), 4.2, -4)));
      for (let i = 0; i < n; i++) {
        const q = new THREE.Group();
        q.position.set(X(i), 0.8, -4);
        g.add(q);
        const ri = rt * 0.9,
          pr = [
            [0, 0],
            [rt * 0.52, 0.12],
            [rt * 0.83, 0.5],
            [rt, 1.2],
            [rt, H],
            [rt + 0.22, H + 0.15],
          ].map((p) => new THREE.Vector2(...p)),
          gl = new THREE.Mesh(new THREE.LatheGeometry(pr, 40), K.glass());
        gl.renderOrder = 3;
        q.add(gl);
        const col = pick(o.colors || [c.pale, c.primary, c.primaryAlt], i),
          lm = mat(col, { roughness: 0.2, emissive: col, emissiveIntensity: 0.18 }),
          lq = mesh(new THREE.CylinderGeometry(ri, ri, 1, 36).translate(0, 0.5, 0), lm, 0, 0.75, 0),
          bt = mesh(new THREE.SphereGeometry(ri, 32, 16, 0, 6.283, Math.PI / 2, Math.PI / 2), lm, 0, 0.75, 0),
          top = new THREE.Mesh(
            new THREE.CylinderGeometry(ri, ri, 0.06, 36),
            mat(A.set(col).lerp(B.set('#fff'), 0.45).getHex(), { roughness: 0.15 }),
          );
        bt.scale.y = 0.5;
        q.add(lq, bt, top);
        const bub = Array.from({ length: 9 }, (_, k) => {
          const b = new THREE.Mesh(
            new THREE.SphereGeometry(0.08 + (k % 3) * 0.05, 10, 8),
            new THREE.MeshBasicMaterial({ color: '#fff', transparent: true, opacity: 0.8 }),
          );
          q.add(b);
          return b;
        });
        T.push({ lq, bt, top, bub, h: 0, ri });
        anchors[i] = {
          f: (p) => p.set(X(i), 1.9 + T[i].h + (T[i].h > 7 ? 1.9 : 1.2), -2.4),
          html: () => label(S[x.series[o.id] || 0][i], o.labels[i]),
          cls: i === (o.focus === undefined ? n - 1 : o.focus) ? 'hi' : '',
        };
      }
      if (o.people) {
        const tot = o.people.reduce((a, b) => a + b, 0),
          m = new THREE.InstancedMesh(K.figure, new THREE.MeshStandardMaterial({ roughness: 0.55 }), tot),
          per = Math.max(4, Math.floor(gap / 0.34));
        let k = 0;
        o.people.forEach((v, i) => {
          for (let j = 0; j < v; j++, k++) {
            o3.position.set(X(i) + ((j % per) - (per - 1) / 2) * 0.285, 0, 0.1 + Math.floor(j / per) * 0.44);
            o3.rotation.set(0, 0, 0);
            o3.scale.setScalar(0.56);
            o3.updateMatrix();
            m.setMatrixAt(k, o3.matrix);
            m.setColorAt(k, A.set(c.c1).lerp(B.set('#fff'), (j % 3) * 0.1));
          }
        });
        m.castShadow = m.receiveShadow = true;
        m.frustumCulled = false;
        g.add(m);
      }
      return {
        group: g,
        anchors,
        update(get, t, dt) {
          const v = S[x.series[o.id] || 0],
            mx = Math.max(...v) || 1;
          T.forEach((q, i) => {
            q.h += ((v[i] / mx) * (H - 2.2) * io(clamp(get() * 1.6 - (i * 0.6) / n)) - q.h) * (1 - Math.exp(-dt * 6));
            q.lq.scale.y = small(q.h);
            q.top.position.y = 0.75 + q.h;
            q.lq.visible = q.bt.visible = q.top.visible = q.h > 0.06;
            q.bub.forEach((b, k) => {
              const s = (t * (0.32 + k * 0.05) + k * 0.37) % 1;
              b.position.set(Math.cos(k * 2.4) * q.ri * 0.7, 0.6 + s * q.h, Math.abs(Math.sin(k * 2.4)) * q.ri * 0.7 + 0.2);
              b.scale.setScalar(small(Math.min(1, s * 5) * (q.h > 0.8 ? 1 : 0)));
            });
          });
        },
      };
    },
    /** Things that float as high as their value; values per period. Channel 0..1 = launch, ".step" = period index. */
    risers(o, x) {
      const { c } = x,
        n = o.items.length,
        g = new THREE.Group(),
        gap = Math.min(3.6, 24 / n),
        mx = Math.max(...o.items.flatMap((i) => i.values)),
        anchors = {},
        top = o.height || 12,
        mk = o.shape === 'bubble' ? K.bubble : K.balloon;
      const L = o.items.map((it, i) => {
        const col = it.color || c.pale,
          b = o.make ? o.make(K, it, i) : mk(col, it.color2 || c.paper),
          s = (it.big ? 1.1 : 0.92) * Math.min(1, gap / 2.9),
          X = (i - (n - 1) / 2) * gap,
          rope = mesh(new THREE.CylinderGeometry(0.025, 0.025, 1, 5).translate(0, 0.5, 0), mat(c.ink), X, 0, (i % 2) * -2.6, false);
        b.scale.setScalar(s);
        g.add(b, rope);
        const q = { b, X, z: (i % 2) * -2.6, rope, s, val: it.values[0] };
        anchors[i] = {
          f: (p) => p.set(X, b.position.y + 4.7 * s, q.z),
          html: () => label(q.val, it.name),
          cls: 'sm' + (it.big ? ' hi' : ''),
        };
        return q;
      });
      const rl = new THREE.Group(),
        RX = (-n * gap) / 2 - 1.2;
      rl.position.set(RX, 0, -3.5);
      g.add(rl);
      rl.add(mesh(rbox(1.1, top + 1.6, 0.25, 0.08), mat(c.c4), 0, (top + 1.6) / 2, 0));
      for (let i = 0; i <= 12; i++)
        rl.add(
          mesh(new THREE.BoxGeometry(i % 5 ? 0.4 : 0.75, 0.06, 0.04), mat(c.ink), i % 5 ? 0.33 : 0.16, (i * top) / 12 + 0.4, 0.14, false),
        );
      return {
        group: g,
        anchors,
        update(get, t) {
          const a = get('step'),
            up = out(get());
          L.forEach((q, i) => {
            const V = o.items[i].values,
              k = Math.min(Math.max(0, V.length - 2), Math.floor(a)),
              v = V.length > 1 ? lerp(V[k], V[k + 1], clamp(a - k)) : V[0];
            q.val = Math.round(v);
            const h = (v / mx) * top * up + 0.15,
              y = h + Math.sin(t * 0.9 + i * 1.7) * 0.13 * up;
            q.b.position.set(q.X + Math.sin(t * 0.5 + i) * 0.08, y, q.z);
            q.b.rotation.set(Math.sin(t * 0.7 + i) * 0.03, t * 0.12 + i, Math.cos(t * 0.6 + i) * 0.03);
            q.rope.scale.y = small(y);
          });
        },
      };
    },
    /** A floor of n tiles that flip; `marks` of them stand up. Channel 0..1 = flipped, ".marks" 0..1. Use it for "many X, few Y". */
    tiles(o, x) {
      const { c } = x,
        n = o.n,
        cols = o.cols || Math.ceil(Math.sqrt(n * 2.2)),
        rows = Math.ceil(n / cols),
        g = new THREE.Group(),
        u = 23 / cols,
        v = Math.min(u * 1.1, 12.4 / rows),
        s = Math.min(u, v) * 0.9;
      g.position.set(0, 0.55, -1.4);
      g.rotation.x = 0.16;
      const m = new THREE.InstancedMesh(rbox(s, s, 0.09, 0.035, 1), new THREE.MeshStandardMaterial({ roughness: 0.5 }), n);
      m.castShadow = m.receiveShadow = true;
      m.frustumCulled = false;
      g.add(m, mesh(rbox(cols * u + 1.2, 0.5, rows * v + 1.2, 0.2, 3), mat(c.wood), 0, -0.42, 0));
      const T = Array.from({ length: n }, (_, i) => v3(((i % cols) - (cols - 1) / 2) * u, 0, (Math.floor(i / cols) - (rows - 1) / 2) * v));
      const k = o.marks || 0,
        sh = new THREE.Shape();
      sh.moveTo(-0.5, 0.62);
      sh.lineTo(-0.28, 0.82);
      sh.lineTo(-0.06, 0.5);
      sh.lineTo(0.5, 1.32);
      sh.lineTo(0.74, 1.14);
      sh.lineTo(-0.04, 0);
      sh.closePath();
      const mg = o.markGeometry
          ? o.markGeometry(K)
          : new THREE.ExtrudeGeometry(sh, {
              depth: 0.2,
              bevelEnabled: true,
              bevelSize: 0.035,
              bevelThickness: 0.035,
              bevelSegments: 2,
            }).translate(0, 0, -0.1),
        mk = new THREE.InstancedMesh(
          mg,
          new THREE.MeshStandardMaterial({
            color: o.markColor || c.c4,
            roughness: 0.3,
            emissive: o.markColor || c.c4,
            emissiveIntensity: 0.55,
          }),
          Math.max(1, k),
        );
      mk.castShadow = true;
      mk.frustumCulled = false;
      if (k) g.add(mk);
      const r = rng(77),
        sel = T.map((p, i) => [r() + (p.z < -3 ? 0.3 : 0) + (p.x < -8 ? 0.4 : 0), i])
          .sort((a, b) => a[0] - b[0])
          .slice(0, k)
          .map((q) => q[1]),
        C0 = new THREE.Color(o.color0 || c.paper),
        C1 = o.color ? [].concat(o.color) : [c.primary, c.pale],
        D = new THREE.Color(c.dim);
      let l0 = -1,
        l1 = -1;
      return {
        group: g,
        count: n,
        anchors: { all: { f: (p) => p.set(0, 2, -7), html: o.label || '' } },
        update(get, t) {
          const a = get(),
            b = get('marks');
          if (a !== l0 || b !== l1) {
            l0 = a;
            l1 = b;
            const dim = clamp(b * 1.5) * 0.8;
            for (let i = 0; i < n; i++) {
              const w = ((i % cols) / cols) * 0.72 + (((i * 7919) % 100) / 100) * 0.28,
                e = clamp((a * 1.35 - w) / 0.35),
                q = io(e);
              o3.position.copy(T[i]);
              o3.position.y = 0.12 + Math.sin(Math.PI * e) * 1.5;
              o3.rotation.set(-Math.PI / 2 + q * Math.PI, 0, 0);
              o3.scale.setScalar(1);
              o3.updateMatrix();
              m.setMatrixAt(i, o3.matrix);
              m.setColorAt(
                i,
                A.copy(C0)
                  .lerp(B.set(pick(C1, i)), clamp(q * 1.4 - 0.2))
                  .lerp(D, dim),
              );
            }
            m.instanceMatrix.needsUpdate = true;
            m.instanceColor.needsUpdate = true;
          }
          mk.visible = b > 0.001;
          if (b > 0.001) {
            sel.forEach((p, i) => {
              o3.position.copy(T[p]);
              o3.position.y = 0.12;
              o3.rotation.set(-0.1, Math.sin(t * 0.8 + i) * 0.16, 0);
              o3.scale.setScalar(small(back(clamp((b * 1.8 - i / k) / 0.8)) * (o.markScale || 1.05)));
              o3.updateMatrix();
              mk.setMatrixAt(i, o3.matrix);
            });
            mk.instanceMatrix.needsUpdate = true;
          }
        },
      };
    },
    /** Bars as crystals, pencils or blocks, true to scale from zero. Channel 0..1 = growth. */
    columns(o, x) {
      const { c } = x,
        n = o.items.length,
        g = new THREE.Group(),
        gap = Math.min(3.4, 21 / n),
        mx = Math.max(...o.items.map((i) => i.value)),
        top = o.height || 12.5,
        cs = [c.primary, c.c4, c.c1, c.c2, c.c3, c.primaryAlt, c.pale],
        anchors = {};
      const L = o.items.map((it, i) => {
        const h = (it.value / mx) * top,
          m = K.column(o.shape || 'bar', Math.max(0.3, h), it.color || pick(cs, i), c.paper),
          X = (i - (n - 1) / 2) * gap;
        m.position.set(X, -h - 1, -1.5);
        g.add(m);
        anchors[i] = {
          f: (p) => p.set(X, h + 0.9 + (i > 1 && n > 5 ? (i % 2) * 1.3 : 0), -1.2),
          html: label(it.label || it.value, it.name),
          cls: 'sm' + (i ? '' : ' hi'),
        };
        return { m, h };
      });
      return {
        group: g,
        anchors,
        update(get) {
          L.forEach((q, i) => {
            const e = back(clamp(get() * 1.6 - (i * 0.6) / n));
            q.m.visible = e > 0.001;
            q.m.position.y = -Math.max(0.3, q.h) - 0.8 + (Math.max(0.3, q.h) + 0.8) * e;
          });
        },
      };
    },
    /** Two or three gateways: choices, bets, paths not yet taken. Channel 0..1 = open. */
    portals(o, x) {
      const { c } = x,
        n = o.items.length,
        g = new THREE.Group(),
        gap = n > 2 ? 11.6 : 13.2,
        k = n > 2 ? 0.82 : 1,
        anchors = {},
        L = o.items.map((it, i) => {
          const X = (i - (n - 1) / 2) * gap,
            col = it.color || [c.primary, c.c1, c.c2][i],
            q = new THREE.Group();
          q.position.set(X, 5.6 * k, -3);
          q.rotation.y = -X * 0.035;
          g.add(q);
          const sh = new THREE.Shape(),
            N = 104;
          for (let j = 0; j <= N; j++) {
            const a = (j / N) * 6.2832,
              r = o.plain ? 5.2 : j % 4 === 1 || j % 4 === 2 ? 5.4 : 4.95;
            sh[j ? 'lineTo' : 'moveTo'](Math.cos(a) * r, Math.sin(a) * r);
          }
          const ho = new THREE.Path();
          ho.absarc(0, 0, 4.2, 0, 6.2832, true);
          sh.holes.push(ho);
          const ring = mesh(
              new THREE.ExtrudeGeometry(sh, {
                depth: 0.9,
                bevelEnabled: true,
                bevelSize: 0.08,
                bevelThickness: 0.08,
                bevelSegments: 2,
                curveSegments: 60,
              }).translate(0, 0, -0.45),
              mat(col, { roughness: 0.4 }),
            ),
            un = {
              t: { value: 0 },
              a: { value: new THREE.Color(col) },
              b: { value: new THREE.Color(col).lerp(B.set('#fff'), 0.78) },
              o: { value: 0 },
            };
          const d = new THREE.Mesh(
              new THREE.CircleGeometry(4.25, 64),
              new THREE.ShaderMaterial({
                transparent: true,
                side: THREE.DoubleSide,
                uniforms: un,
                vertexShader: 'varying vec2 p;void main(){p=uv*2.-1.;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
                fragmentShader:
                  'varying vec2 p;uniform float t,o;uniform vec3 a,b;void main(){float r=length(p),g=atan(p.y,p.x);float s=sin(g*3.+r*9.-t*1.6)*.5+.5;s=mix(s,sin(g*5.-r*14.+t*1.1)*.5+.5,.35);vec3 c=mix(a,b,smoothstep(.15,1.,s*.6+(1.-r)*.75));gl_FragColor=vec4(c,step(r,o)*.96);\n#include <colorspace_fragment>\n}',
              }),
            ),
            gl = K.glow(col, 19);
          gl.position.z = -1;
          q.add(ring, d, gl, mesh(rbox(5.6, 1.3, 2.6, 0.2, 3), mat(c.paper), 0, -5.4, 0));
          anchors[i] = { f: (p) => p.set(X, 0.1, 2), html: `<b>${it.title}</b>${it.text || ''}`, cls: 'gate' };
          return { q, ring, un, gl };
        });
      return {
        group: g,
        anchors,
        update(get, t) {
          L.forEach((q, i) => {
            const e = back(clamp(get() * 1.4 - (i * 0.4) / Math.max(1, n - 1)));
            q.q.scale.setScalar((0.55 + 0.45 * e) * k);
            q.ring.rotation.z = (i % 2 ? -1 : 1) * t * 0.22;
            q.un.t.value = t;
            q.un.o.value = e * 1.02;
            q.gl.material.opacity = 0.12 + e * 0.4 * (0.4 + x.dark() * 0.6);
          });
        },
      };
    },
    /** Interlocking gears under the island: invisible work that keeps things turning. Up to 5 labels. Channel 0..1. */
    gears(o, x) {
      const { c } = x,
        g = new THREE.Group(),
        P = [
          [0, 0, 3, 18, c.primary],
          [5.05, 1.5, 2.2, 13, c.c4],
          [-4.95, 1.2, 2.15, 13, c.c1],
          [3.3, -3.75, 1.95, 12, c.c2],
          [-3.2, -3.85, 2, 12, c.c3],
        ],
        anchors = {},
        at = o.at || [2.7, -6.9, 15.6];
      g.position.set(...at);
      const L = o.labels.slice(0, 5).map((s, i) => {
        const [X, Y, r, n, k] = P[i],
          q = K.gear(r, n, 0.7, k);
        q.position.set(X, Y, 0);
        q.add(mesh(new THREE.CylinderGeometry(r * 0.34, r * 0.34, 1.5, 24).rotateX(Math.PI / 2), mat('#fff', { roughness: 0.3 })));
        g.add(q);
        anchors[i] = { f: (p) => p.set(X + at[0], Y + at[1], at[2] + 1.4), html: s, cls: 'mid' };
        return [q, r];
      });
      const w = new THREE.Group();
      w.add(g);
      return {
        group: w,
        anchors,
        update(get, t) {
          const e = back(clamp(get()));
          g.visible = e > 0.001;
          g.scale.setScalar(small(e));
          L.forEach(([q, r], i) => (q.rotation.z = ((i ? -1 : 1) * t * 1.05) / r + i * 0.13));
        },
      };
    },
    /** Large glowing screen. draw(ctx, w, h) paints it once. Always on. */
    screen(o, x) {
      const { c } = x,
        W = o.w || 6.8,
        H = o.h || 9.2,
        k = document.createElement('canvas');
      k.width = 640;
      k.height = Math.round((640 * (H - 0.8)) / (W - 0.7));
      o.draw(k.getContext('2d'), k.width, k.height, c);
      const tx = new THREE.CanvasTexture(k);
      tx.colorSpace = THREE.SRGBColorSpace;
      tx.anisotropy = 4;
      const g = new THREE.Group(),
        q = new THREE.Group();
      g.add(q);
      q.rotation.x = -0.06;
      q.add(mesh(rbox(W, H, 0.5, 0.24, 4), mat('#fff', { roughness: 0.3 }), 0, H / 2, 0));
      const s = new THREE.Mesh(new THREE.PlaneGeometry(W - 0.7, H - 0.8), new THREE.MeshBasicMaterial({ map: tx, toneMapped: false }));
      s.position.set(0, H / 2, 0.27);
      q.add(s);
      const gl = K.glow(o.glow || c.glow, W * 3.6),
        pl = new THREE.PointLight(o.glow || c.glow, 100, 26, 1.7);
      gl.position.set(0, H / 2, -1);
      pl.position.set(0, H / 2, 3);
      g.add(gl, pl);
      return {
        group: g,
        anchors: { top: { f: (p) => p.set(0, H + 1, 0), html: o.label || '' } },
        update() {
          gl.material.opacity = 0.12 + x.dark() * 0.4;
          pl.intensity = 40 + x.dark() * 120;
        },
      };
    },
    /** Open questions, one mark each. Channel 0..1 = appear, 1..2 = leave. Clicking a list item in the caption makes its mark jump. */
    asks(o, x) {
      const { c } = x,
        n = o.n,
        g = new THREE.Group(),
        cols = n > 4 ? Math.ceil(n / 2) : n,
        cs = [c.primary, c.c1, c.c2, c.c3, c.c4, c.primaryAlt],
        L = Array.from({ length: n }, (_, i) => {
          const q = K.question(cs[i % 6]),
            front = i >= cols;
          q.position.set(((i % cols) - (cols - 1) / 2) * Math.min(4.6, 15 / cols) + (front ? 0.5 : -0.5), 0, front ? -1.5 : -4.5);
          q.userData.y = n > 4 && !front ? 5.1 : 0;
          g.add(q);
          return q;
        });
      return {
        group: g,
        anchors: {},
        update(get, t) {
          const v = get(),
            gone = 1 - clamp((v - 1) * 2);
          L.forEach((q, i) => {
            const h = x.hot === i,
              e = back(clamp(v * 1.7 - (i * 0.84) / n)) * gone;
            q.visible = e > 0.001;
            q.scale.setScalar(small(e * (h ? 1.35 : 1)));
            q.position.y = q.userData.y + Math.abs(Math.sin(t * 1.3 + i * 0.7)) * 0.22 + (h ? 1 : 0);
            q.rotation.y = Math.sin(t * 0.7 + i) * 0.35 + (h ? t * 2 : 0);
          });
        },
      };
    },
    /** Celebration for the last beat. The guide cheers too. Channel 0..1. */
    confetti(o, x) {
      const { c } = x,
        n = 260,
        r = rng(44),
        m = new THREE.InstancedMesh(
          new THREE.PlaneGeometry(0.34, 0.2),
          new THREE.MeshStandardMaterial({ side: THREE.DoubleSide, roughness: 0.5 }),
          n,
        ),
        cc = [c.primary, c.c1, c.c2, c.c3, c.c4, '#fff'],
        F = Array.from({ length: n }, (_, i) => {
          m.setColorAt(i, A.set(cc[i % 6]));
          return [(r() - 0.5) * 26, r() * 18, (r() - 0.5) * 14, 1 + r() * 1.6, r() * 6];
        }),
        g = new THREE.Group();
      m.frustumCulled = false;
      g.add(m);
      return {
        group: g,
        anchors: {},
        cheer: true,
        update(get, t) {
          const v = get();
          m.visible = v > 0.001;
          if (!m.visible) return;
          F.forEach((q, i) => {
            o3.position.set(q[0] + Math.sin(t + q[4]) * 0.7, 18 - ((t * q[3] + q[1]) % 18), q[2]);
            o3.rotation.set(t * q[3] * 1.4 + q[4], t * q[3], q[4]);
            o3.scale.setScalar(v);
            o3.updateMatrix();
            m.setMatrixAt(i, o3.matrix);
          });
          m.instanceMatrix.needsUpdate = true;
        },
      };
    },
    /** Anything else: build(kit, colors, ctx) returns { group, update(get, t, dt), anchors }. */
    custom(o, x) {
      const q = o.build(K, x.c, x);
      return { anchors: {}, update() {}, ...q };
    },
  };
  W3D.ICON = ICON;
  W3D.OBJ = OBJ;
})();
