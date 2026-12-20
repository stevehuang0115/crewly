import { computeKeyId, generateMachineKeys, signJson } from './keysync-crypto.js';
import { approveMachine, createGenesis, currentEpoch, derivePin, evaluateTrust, orderNewRecords, recipients, revokeMachine, type Signer } from './keysync-trust.js';
import type { CertPayload, LogRecord, Pin } from './keysync.types.js';

const ACCT = 'acct-1';
const machine = (id: string): Signer => ({ machineId: id, keys: generateMachineKeys() });
const kid = (m: Signer): string => computeKeyId(m.keys.signPub, m.keys.boxPub);
const t = (n: number): string => `2026-12-0${n}T00:00:00.000Z`;
const cert = (c: ReturnType<typeof approveMachine>): LogRecord => ({ kind: 'cert', cert: c });
const rev = (r: ReturnType<typeof revokeMachine>): LogRecord => ({ kind: 'revoke', revocation: r });
const pub = (m: Signer) => ({ machineId: m.machineId, signPub: m.keys.signPub, boxPub: m.keys.boxPub });

/** genesis G, then A approved by G (day 2), B approved by G (day 3). */
function circle(): { G: Signer; A: Signer; B: Signer; log: LogRecord[]; pin: Pin } {
  const G = machine('G'); const A = machine('A'); const B = machine('B');
  const g = createGenesis(ACCT, G, t(1));
  const log: LogRecord[] = [{ kind: 'cert', cert: g.cert }, cert(approveMachine(ACCT, G, pub(A), 0, t(2))), cert(approveMachine(ACCT, G, pub(B), 0, t(3)))];
  return { G, A, B, log, pin: g.pin };
}
const ids = (r: ReturnType<typeof evaluateTrust>): string[] => [...r.trusted.keys()].sort();

describe('evaluateTrust', () => {
  it('trusts a valid chain and reports how many records it examined', () => {
    const { log, pin } = circle();
    const r = evaluateTrust(log, pin);
    expect(ids(r)).toEqual(['A', 'B', 'G']);
    expect(r.examined).toBe(3);
    expect(r.ignored).toEqual([]);
    expect(r.circleChanged).toBe(false);
  });

  it('an empty log trusts nothing and says it examined nothing', () => {
    const { pin } = circle();
    const r = evaluateTrust([], pin);
    expect(r.trusted.size).toBe(0);
    expect(r.examined).toBe(0);
  });

  it('a machine approved by a machine that is not trusted is ignored (chain not rooted at genesis)', () => {
    const { log, pin } = circle();
    const X = machine('X'); const Y = machine('Y');
    const bogus = approveMachine(ACCT, X, pub(Y), 0, t(4));
    const r = evaluateTrust([...log, cert(bogus)], pin);
    expect(r.trusted.has('Y')).toBe(false);
    expect(r.ignored.map((i) => i.reason)).toContain('approver-not-trusted');
  });

  it('a forged certificate (signed with the wrong key) is ignored', () => {
    const { log, pin, A } = circle();
    const Z = machine('Z');
    const forged = approveMachine(ACCT, A, pub(Z), 0, t(4));
    forged.sig = signJson(generateMachineKeys().signPriv, forged.payload);
    const r = evaluateTrust([...log, cert(forged)], pin);
    expect(r.trusted.has('Z')).toBe(false);
    expect(r.ignored.map((i) => i.reason)).toContain('bad-signature');
  });

  it('a certificate whose key id does not match its keys is ignored', () => {
    const { log, pin, G } = circle();
    const Z = machine('Z');
    const c = approveMachine(ACCT, G, pub(Z), 0, t(4));
    (c.payload as CertPayload).keyId = '0000000000000000';
    c.sig = signJson(G.keys.signPriv, c.payload);
    expect(evaluateTrust([...log, cert(c)], pin).ignored.map((i) => i.reason)).toContain('key-id-mismatch');
  });

  it('a cycle of approvals without a genesis gives nothing', () => {
    const P = machine('P'); const Q = machine('Q');
    const pin = createGenesis(ACCT, machine('G'), t(1)).pin;
    const r = evaluateTrust([cert(approveMachine(ACCT, P, pub(Q), 0, t(2))), cert(approveMachine(ACCT, Q, pub(P), 0, t(2)))], pin);
    expect(r.trusted.size).toBe(0);
  });

  it('a machine cannot be re-registered under a different key', () => {
    const { log, pin, G } = circle();
    const A2 = machine('A');
    const r = evaluateTrust([...log, cert(approveMachine(ACCT, G, pub(A2), 0, t(4)))], pin);
    expect(r.ignored.map((i) => i.reason)).toContain('key-mismatch');
    expect(r.trusted.get('A')?.keyId).not.toBe(kid(A2));
  });

  describe('root pinning', () => {
    it('Cloud presents a parallel genesis and chain: none of it is trusted, the circle is flagged changed', () => {
      const { log, pin } = circle();
      const E = machine('E'); const F = machine('F');
      const evil = createGenesis(ACCT, E, t(1));
      const evilLog: LogRecord[] = [{ kind: 'cert', cert: evil.cert }, cert(approveMachine(ACCT, E, pub(F), 0, t(2)))];
      for (const presented of [evilLog, [...evilLog, ...log], [...log, ...evilLog]]) {
        const r = evaluateTrust(presented, pin);
        expect(r.trusted.has('E')).toBe(false);
        expect(r.trusted.has('F')).toBe(false);
        expect(r.circleChanged).toBe(true);
        expect(recipients(r, 'A').map((m) => m.machineId)).not.toContain('E');
      }
    });

    it('a second genesis with the same machine id but another key is not accepted', () => {
      const { log, pin } = circle();
      const G2 = machine('G');
      const r = evaluateTrust([...log, { kind: 'cert', cert: createGenesis(ACCT, G2, t(5)).cert }], pin);
      expect(r.circleChanged).toBe(true);
      expect(r.trusted.get('G')?.keyId).toBe(pin.genesisKeyId);
    });

    it('records of another account are ignored', () => {
      const { pin } = circle();
      const O = machine('O');
      expect(evaluateTrust([{ kind: 'cert', cert: createGenesis('other-acct', O, t(1)).cert }], pin).ignored[0].reason).toBe('other-account');
    });

    it('derivePin walks the chain to the genesis and pins it', () => {
      const { log, pin, A } = circle();
      const p = derivePin(ACCT, 'A', log);
      expect(p.genesisKeyId).toBe(pin.genesisKeyId);
      expect(p.chain.map((c) => c.payload.machineId)).toEqual(['G', 'A']);
      expect(evaluateTrust(log, p).trusted.has('A')).toBe(true);
      expect(kid(A)).toBe(p.chain[1].payload.keyId);
    });

    it('derivePin refuses a root the owner did not confirm, a broken link and a missing chain', () => {
      const { log } = circle();
      expect(() => derivePin(ACCT, 'A', log, 'ffffffffffffffff')).toThrow('not the one the owner confirmed');
      expect(() => derivePin(ACCT, 'nobody', log)).toThrow('no certificate chain');
      const tampered = structuredClone(log);
      (tampered[1] as { cert: { sig: string } }).cert.sig = 'AAAA';
      expect(() => derivePin(ACCT, 'A', tampered)).toThrow('signature invalid');
    });
  });

  describe('revocation rules', () => {
    it('a revocation removes the machine and counts one epoch', () => {
      const { log, pin, G, B } = circle();
      const r = evaluateTrust([...log, rev(revokeMachine(ACCT, G, 'B', 0, t(4)))], pin);
      expect(ids(r)).toEqual(['A', 'G']);
      expect(r.revoked.has('B')).toBe(true);
      expect(currentEpoch(r)).toBe(1);
      expect(recipients(r, 'G').map((m) => m.machineId)).toEqual(['A']);
      expect(kid(B)).toBeDefined();
    });

    it('a revoked machine cannot be brought back by a later certificate', () => {
      const { log, pin, G, B } = circle();
      const r = evaluateTrust([...log, rev(revokeMachine(ACCT, G, 'B', 0, t(4))), cert(approveMachine(ACCT, G, pub(B), 1, t(5)))], pin);
      expect(r.trusted.has('B')).toBe(false);
      expect(r.ignored.map((i) => i.reason)).toContain('machine-revoked');
    });

    it('a revocation signed by a revoked machine is void', () => {
      const { log, pin, G, A, B } = circle();
      const r = evaluateTrust([...log, rev(revokeMachine(ACCT, G, 'A', 0, t(4))), rev(revokeMachine(ACCT, A, 'B', 1, t(5)))], pin);
      expect(r.trusted.has('B')).toBe(true);
      expect(r.ignored.map((i) => i.reason)).toContain('revoker-not-trusted');
      expect(kid(B)).toBeDefined();
    });

    it('approvals signed after the signer\'s own revocation are void; its earlier approvals stand', () => {
      const { log, pin, G, A } = circle();
      const early = machine('EARLY'); const late = machine('LATE');
      const r = evaluateTrust([
        ...log,
        cert(approveMachine(ACCT, A, pub(early), 0, t(4))),
        rev(revokeMachine(ACCT, G, 'A', 0, t(5))),
        cert(approveMachine(ACCT, A, pub(late), 1, t(6))),
      ], pin);
      expect(r.trusted.has('EARLY')).toBe(true);
      expect(r.trusted.has('LATE')).toBe(false);
      expect(r.trusted.has('A')).toBe(false);
    });

    it('mutual revocation: the earlier-approved machine wins, whatever the log order', () => {
      const { log, pin, A, B } = circle(); // A approved day 2, B day 3
      const aRevB = rev(revokeMachine(ACCT, A, 'B', 0, t(4)));
      const bRevA = rev(revokeMachine(ACCT, B, 'A', 0, t(4)));
      for (const order of [[aRevB, bRevA], [bRevA, aRevB]]) {
        const r = evaluateTrust([...log, ...order], pin);
        expect(ids(r)).toEqual(['A', 'G']);
        expect(r.revoked.has('B')).toBe(true);
        expect(r.revoked.has('A')).toBe(false);
      }
    });

    it('mutual revocation with equal approval time: the lower key id wins', () => {
      const G = machine('G'); const A = machine('A'); const B = machine('B');
      const g = createGenesis(ACCT, G, t(1));
      const log: LogRecord[] = [{ kind: 'cert', cert: g.cert }, cert(approveMachine(ACCT, G, pub(A), 0, t(2))), cert(approveMachine(ACCT, G, pub(B), 0, t(2)))];
      const [low, high] = kid(A) < kid(B) ? [A, B] : [B, A];
      for (const order of [[0, 1], [1, 0]]) {
        const recs = [rev(revokeMachine(ACCT, low, high.machineId, 0, t(4))), rev(revokeMachine(ACCT, high, low.machineId, 0, t(4)))];
        const r = evaluateTrust([...log, recs[order[0]], recs[order[1]]], g.pin);
        expect(r.trusted.has(low.machineId)).toBe(true);
        expect(r.trusted.has(high.machineId)).toBe(false);
      }
    });

    it('the genesis machine cannot be revoked by another, only by itself', () => {
      const { log, pin, A, G } = circle();
      const byOther = evaluateTrust([...log, rev(revokeMachine(ACCT, A, 'G', 0, t(4)))], pin);
      expect(byOther.trusted.has('G')).toBe(true);
      expect(byOther.ignored.map((i) => i.reason)).toContain('genesis-protected');
      const bySelf = evaluateTrust([...log, rev(revokeMachine(ACCT, G, 'G', 0, t(4)))], pin);
      expect(bySelf.trusted.has('G')).toBe(false);
    });

    it('a machine can remove itself', () => {
      const { log, pin, B } = circle();
      expect(evaluateTrust([...log, rev(revokeMachine(ACCT, B, 'B', 0, t(4)))], pin).trusted.has('B')).toBe(false);
    });

    it('a stolen trusted machine that revokes the owner machines first loses to the earlier-approved ones', () => {
      const { log, pin, A, B } = circle();
      // B (the stolen one, approved later) revokes A and G-approved helper first; A revokes B back
      const r = evaluateTrust([...log, rev(revokeMachine(ACCT, B, 'A', 0, t(4))), rev(revokeMachine(ACCT, A, 'B', 0, t(5)))], pin);
      expect(r.trusted.has('A')).toBe(true);
      expect(r.trusted.has('B')).toBe(false);
    });

    it('a duplicate revocation does not bump the epoch twice', () => {
      const { log, pin, G } = circle();
      const r = evaluateTrust([...log, rev(revokeMachine(ACCT, G, 'B', 0, t(4))), rev(revokeMachine(ACCT, G, 'B', 1, t(5)))], pin);
      expect(currentEpoch(r)).toBe(1);
      expect(r.ignored.map((i) => i.reason)).toContain('already-revoked');
    });

    it('a revocation that names a different key id for the revoker is ignored even when correctly signed', () => {
      const { log, pin, G } = circle();
      const r = revokeMachine(ACCT, G, 'B', 0, t(4));
      r.payload.byKeyId = '0000000000000000';
      r.sig = signJson(G.keys.signPriv, r.payload);
      const res = evaluateTrust([...log, rev(r)], pin);
      expect(res.trusted.has('B')).toBe(true);
      expect(res.ignored.map((i) => i.reason)).toContain('revoker-not-trusted');
    });

    it('a revocation with a bad signature is ignored', () => {
      const { log, pin, G } = circle();
      const bad = revokeMachine(ACCT, G, 'B', 0, t(4));
      bad.sig = signJson(generateMachineKeys().signPriv, bad.payload);
      const r = evaluateTrust([...log, rev(bad)], pin);
      expect(r.trusted.has('B')).toBe(true);
    });
  });
});

describe('order of records does not decide trust (orderNewRecords)', () => {
  // G genesis (day 1); A approved day 2; H approved by A day 3 (before A is revoked); A revoked by G day 4; H2 approved by A day 5 (after).
  function scenario() {
    const G = machine('G'); const A = machine('A'); const H = machine('H'); const H2 = machine('H2');
    const g = createGenesis(ACCT, G, t(1));
    const recs: LogRecord[] = [
      { kind: 'cert', cert: g.cert },
      cert(approveMachine(ACCT, G, pub(A), 0, t(2))),
      cert(approveMachine(ACCT, A, pub(H), 0, t(3))),
      rev(revokeMachine(ACCT, G, 'A', 0, t(4))),
      cert(approveMachine(ACCT, A, pub(H2), 1, t(5))),
    ];
    return { pin: g.pin, recs };
  }
  const perms = <T,>(a: T[]): T[][] => (a.length <= 1 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));

  it('a fresh machine reaches the same answer from every presentation order (all 120 permutations)', () => {
    const { pin, recs } = scenario();
    const outcomes = new Set<string>();
    let checked = 0;
    for (const p of perms(recs)) {
      const r = evaluateTrust(orderNewRecords(p.map((rec, i) => ({ rec, logSeq: i })), false), pin);
      outcomes.add(JSON.stringify([...r.trusted.keys()].sort()) + JSON.stringify([...r.revoked].sort()));
      checked++;
    }
    expect(checked).toBe(120);
    // H was approved by A, who is revoked in the same batch: H is void and must be approved again
    expect([...outcomes]).toEqual(['["G"]["A"]']);
  });

  it('after a local revocation of A, a record A signed that was not yet accepted stays void wherever Cloud places it', () => {
    const { pin, recs } = scenario();
    const known = recs.slice(0, 2).concat(recs[3]); // genesis, A, revocation of A applied locally
    const late = recs[4]; // H2, approved by A: new to this machine
    // Cloud claims it sits at position 0, before everything
    const appended = [...known, ...orderNewRecords([{ rec: late, logSeq: -1 }], true)];
    const r = evaluateTrust(appended, pin);
    expect(r.trusted.has('H2')).toBe(false);
    expect(r.ignored.map((i) => i.reason)).toContain('approver-not-trusted');
    // the same record placed first by a naive Cloud-order evaluation WOULD be accepted (why the local log matters)
    // (a record that claims epoch 0 and whose position Cloud puts before the revocation)
    const lateRec = late.kind === 'cert' ? { kind: 'cert' as const, cert: { ...late.cert, payload: { ...late.cert.payload, epoch: 0 } } } : late;
    expect(evaluateTrust([recs[0], recs[1], lateRec, recs[3]], pin).trusted.has('H2')).toBe(false); // bad signature: payload changed
    expect(evaluateTrust([recs[0], recs[1], recs[2], recs[3]], pin).trusted.has('H')).toBe(true); // H was accepted before the revocation
  });

  it('Cloud logSeq is ignored for a machine with an empty log and orders only free records for one with history', () => {
    const G = machine('G'); const A = machine('A'); const B = machine('B');
    const g = createGenesis(ACCT, G, t(1));
    const ca = cert(approveMachine(ACCT, G, pub(A), 0, t(2)));
    const cb = cert(approveMachine(ACCT, G, pub(B), 0, t(3)));
    const free = [{ rec: cb, logSeq: 1 }, { rec: ca, logSeq: 2 }];
    expect(orderNewRecords(free, false)[0]).toBe(ca); // empty log: signed time decides
    expect(orderNewRecords(free, true)[0]).toBe(cb); // history: logSeq orders the free records
    expect(orderNewRecords([{ rec: ca, logSeq: 9 }, { rec: { kind: 'cert', cert: g.cert }, logSeq: 8 }], false)[0]).toEqual({ kind: 'cert', cert: g.cert });
  });

  // (a)+(b) backdated helper: X is revoked, and X signs a helper H with a time before the revocation
  function backdated() {
    const G = machine('G'); const X = machine('X'); const H = machine('H');
    const g = createGenesis(ACCT, G, t(1));
    const recs: LogRecord[] = [
      { kind: 'cert', cert: g.cert },
      cert(approveMachine(ACCT, G, pub(X), 0, t(2))),
      rev(revokeMachine(ACCT, G, 'X', 0, t(5))),
      cert(approveMachine(ACCT, X, pub(H), 1, t(3))), // backdated: signed after the revocation, claims day 3
    ];
    return { pin: g.pin, recs, X, H };
  }

  it('a backdated helper signed by a machine revoked in the same batch is never trusted: every order, every logSeq, fresh machine', () => {
    const { pin, recs } = backdated();
    let checked = 0;
    for (const p of perms(recs)) {
      for (const seq of [(i: number) => i, (i: number) => -i, (i: number) => (i * 7) % 5]) {
        const r = evaluateTrust(orderNewRecords(p.map((rec, i) => ({ rec, logSeq: seq(i) })), false), pin);
        expect([...r.trusted.keys()].sort()).toEqual(['G']);
        expect([...r.revoked]).toEqual(['X']);
        checked++;
      }
    }
    expect(checked).toBe(72);
  });

  it('the same for a machine with history (revocation and helper arrive together, any logSeq)', () => {
    const { pin, recs } = backdated();
    const local = [recs[0], recs[1]];
    for (const seqs of [[5, 1], [1, 5], [3, 3]]) {
      for (const order of [[recs[2], recs[3]], [recs[3], recs[2]]]) {
        const fresh = order.map((rec, i) => ({ rec, logSeq: seqs[i] }));
        const r = evaluateTrust([...local, ...orderNewRecords(fresh, true)], pin);
        expect(r.trusted.has('H')).toBe(false);
        expect(r.revoked.has('X')).toBe(true);
      }
    }
  });

  it('(c) a certificate X signed that this machine already holds stays valid after X is revoked', () => {
    const { pin, recs, X, H } = backdated();
    const early = cert(approveMachine(ACCT, X, pub(H), 0, t(3))); // signed while X was trusted, accepted before the revocation arrived
    const known = [recs[0], recs[1], early];
    const r = evaluateTrust([...known, ...orderNewRecords([{ rec: recs[2] }], true)], pin);
    expect(r.trusted.has('H')).toBe(true);
    expect(r.revoked.has('X')).toBe(true);
  });

  it('a mutual-revocation deadlock is broken by a revocation, never by a backdated certificate: both outcomes, every order', () => {
    // A and B revoke each other; H is signed by A with the earliest time of all (backdated)
    const build = (aFirst: boolean) => {
      const G = machine('G'); const A = machine('A'); const B = machine('B'); const H = machine('H');
      const g = createGenesis(ACCT, G, t(1));
      const recs: LogRecord[] = [
        { kind: 'cert', cert: g.cert },
        cert(approveMachine(ACCT, G, pub(A), 0, aFirst ? t(2) : t(3))),
        cert(approveMachine(ACCT, G, pub(B), 0, aFirst ? t(3) : t(2))),
        rev(revokeMachine(ACCT, A, 'B', 0, t(6))),
        rev(revokeMachine(ACCT, B, 'A', 0, t(6))),
        cert(approveMachine(ACCT, A, pub(H), 0, t(1))), // backdated: sorts before everything else
      ];
      return { pin: g.pin, recs };
    };
    for (const aFirst of [true, false]) {
      const { pin, recs } = build(aFirst);
      let checked = 0;
      for (const p of perms(recs)) {
        const r = evaluateTrust(orderNewRecords(p.map((rec) => ({ rec })), false), pin);
        if (aFirst) { // A was approved first: A stands, B is removed, A's helper is fine
          expect([...r.trusted.keys()].sort()).toEqual(['A', 'G', 'H']);
          expect([...r.revoked]).toEqual(['B']);
        } else { // B was approved first: B stands, A is removed, A's helper is void
          expect([...r.trusted.keys()].sort()).toEqual(['B', 'G']);
          expect([...r.revoked]).toEqual(['A']);
        }
        checked++;
      }
      expect(checked).toBe(720);
    }
  });

  it('stolen X revokes Y at the same moment and approves a backdated helper H: any logSeq, fresh machine or one with history', () => {
    for (const yFirst of [true, false]) { // who was approved first
      const G = machine('G'); const X = machine('X'); const Y = machine('Y'); const H = machine('H');
      const g = createGenesis(ACCT, G, t(1));
      const cx = cert(approveMachine(ACCT, G, pub(X), 0, yFirst ? t(3) : t(2)));
      const cy = cert(approveMachine(ACCT, G, pub(Y), 0, yFirst ? t(2) : t(3)));
      const revX = rev(revokeMachine(ACCT, Y, 'X', 0, t(6)));
      const revY = rev(revokeMachine(ACCT, X, 'Y', 0, t(6)));
      const helper = cert(approveMachine(ACCT, X, pub(H), 0, t(1))); // backdated
      const expectTrusted = yFirst ? ['G', 'Y'] : ['G', 'H', 'X'];
      const expectRevoked = yFirst ? ['X'] : ['Y'];
      const patterns = [(i: number) => i, (i: number) => -i, (i: number) => (i * 5) % 7];
      let checked = 0;
      for (const p of perms([{ kind: 'cert', cert: g.cert } as LogRecord, cx, cy, revX, revY, helper])) {
        for (const seq of patterns) {
          const r = evaluateTrust(orderNewRecords(p.map((rec, i) => ({ rec, logSeq: seq(i) })), false), g.pin);
          expect([...r.trusted.keys()].sort()).toEqual(expectTrusted);
          expect([...r.revoked]).toEqual(expectRevoked);
          checked++;
        }
      }
      expect(checked).toBe(2160);
      // a machine that already holds the three certificates and receives the rest in one batch
      const local = [{ kind: 'cert', cert: g.cert } as LogRecord, cx, cy];
      for (const p of perms([revX, revY, helper])) {
        for (const seq of patterns) {
          const r = evaluateTrust([...local, ...orderNewRecords(p.map((rec, i) => ({ rec, logSeq: seq(i) })), true)], g.pin);
          expect([...r.trusted.keys()].sort()).toEqual(expectTrusted);
          expect([...r.revoked]).toEqual(expectRevoked);
        }
      }
    }
  });

  it('a machine that leaves (revokes itself) keeps the helpers it approved earlier', () => {
    const G = machine('G'); const X = machine('X'); const H = machine('H');
    const g = createGenesis(ACCT, G, t(1));
    const recs: LogRecord[] = [
      { kind: 'cert', cert: g.cert },
      cert(approveMachine(ACCT, G, pub(X), 0, t(2))),
      cert(approveMachine(ACCT, X, pub(H), 0, t(3))),
      rev(revokeMachine(ACCT, X, 'X', 0, t(4))),
    ];
    for (const p of perms(recs)) {
      const r = evaluateTrust(orderNewRecords(p.map((rec) => ({ rec })), false), g.pin);
      expect([...r.trusted.keys()].sort()).toEqual(['G', 'H']);
      expect([...r.revoked]).toEqual(['X']);
    }
  });

  it('free records come out in signed-time order (six certificates, shuffled)', () => {
    const G = machine('G');
    const ms = Array.from({ length: 6 }, (_, i) => machine(`F${i}`));
    const recs = ms.map((m, i) => cert(approveMachine(ACCT, G, pub(m), 0, t(2 + i))));
    const out = orderNewRecords([...recs].reverse().map((rec) => ({ rec })), false);
    expect(out).toEqual(recs);
  });

  it('(d) mutual revocation in one batch: the earlier-approved machine wins whatever the order and logSeq', () => {
    const G = machine('G'); const A = machine('A'); const B = machine('B');
    const g = createGenesis(ACCT, G, t(1));
    const recs: LogRecord[] = [
      { kind: 'cert', cert: g.cert },
      cert(approveMachine(ACCT, G, pub(A), 0, t(2))),
      cert(approveMachine(ACCT, G, pub(B), 0, t(3))),
      rev(revokeMachine(ACCT, A, 'B', 0, t(5))),
      rev(revokeMachine(ACCT, B, 'A', 0, t(5))),
    ];
    let checked = 0;
    for (const p of perms(recs)) {
      for (const seq of [(i: number) => i, (i: number) => -i]) {
        const r = evaluateTrust(orderNewRecords(p.map((rec, i) => ({ rec, logSeq: seq(i) })), false), g.pin);
        expect([...r.trusted.keys()].sort()).toEqual(['A', 'G']);
        expect([...r.revoked]).toEqual(['B']);
        checked++;
      }
    }
    expect(checked).toBe(240);
  });

  it('a certificate sorts after its approver even when every certificate carries the same time (chain of 6, 8 random runs)', () => {
    for (let run = 0; run < 8; run++) {
      const ms = Array.from({ length: 6 }, (_, i) => machine(`M${i}`));
      const g = createGenesis(ACCT, ms[0], t(1));
      const recs: LogRecord[] = [{ kind: 'cert', cert: g.cert }];
      for (let i = 1; i < ms.length; i++) recs.push(cert(approveMachine(ACCT, ms[i - 1], pub(ms[i]), 0, t(1))));
      const shuffled = [...recs].sort(() => Math.random() - 0.5);
      const r = evaluateTrust(orderNewRecords(shuffled.map((rec) => ({ rec })), false), g.pin);
      expect(r.trusted.size).toBe(6);
    }
  });
});

