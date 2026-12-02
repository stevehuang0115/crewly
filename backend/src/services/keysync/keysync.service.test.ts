import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { SettingsService } from '../settings/settings.service.js';
import { computeFingerprint, computeKeyId, generateMachineKeys } from './keysync-crypto.js';
import { FakeKeysyncCloud } from './keysync-fake-cloud.js';
import { KeysyncService, type KeysyncLogger } from './keysync.service.js';
import { createGenesis, type Signer } from './keysync-trust.js';

const ACCT = 'acct-1';
const VALUE = (n: string): string => `PLACEHOLDER-secret-${n}`;

interface Rig {
  cloud: FakeKeysyncCloud;
  logs: string[];
  clock: { t: number };
  homes: string[];
}
interface Machine {
  id: string;
  home: string;
  settings: SettingsService;
  svc: KeysyncService;
}

const newRig = (): Rig => ({ cloud: new FakeKeysyncCloud(), logs: [], clock: { t: Date.parse('2026-12-02T06:00:00.000Z') }, homes: [] });

async function machine(rig: Rig, id: string, name = id, initial?: Record<string, string>): Promise<Machine> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), `keysync-${id}-`));
  rig.homes.push(home);
  const settings = new SettingsService({ settingsDir: home });
  if (initial) await settings.updateSettings({ apiKeys: { global: initial } });
  const logger: KeysyncLogger = {
    info: (m, meta) => rig.logs.push(`${m} ${JSON.stringify(meta ?? {})}`),
    warn: (m, meta) => rig.logs.push(`${m} ${JSON.stringify(meta ?? {})}`),
    error: (m, meta) => rig.logs.push(`${m} ${JSON.stringify(meta ?? {})}`),
  };
  const svc = new KeysyncService({
    crewlyHome: home, accountId: ACCT, machineId: id, deviceName: name, cloud: rig.cloud.as(id), logger,
    now: () => new Date(rig.clock.t),
    settings: {
      getApiKeys: async () => (await settings.getSettings()).apiKeys,
      applyApiKeys: async (n) => { await settings.applySyncedApiKeys(n); },
      setApiKeysLocal: async (n) => { await settings.setApiKeysLocal(n); },
      onApiKeysChanged: (l) => settings.onApiKeysChanged(l),
    },
  });
  return { id, home, settings, svc };
}
const keyOf = async (m: Machine, p: 'openai' | 'gemini' | 'anthropic'): Promise<string | undefined> =>
  (await m.settings.getSettings()).apiKeys?.global?.[p] || undefined;
const setKey = (m: Machine, p: 'openai' | 'gemini' | 'anthropic', v: string): Promise<unknown> =>
  m.settings.updateSettings({ apiKeys: { global: { [p]: v } } });
const fp = (rig: Rig, id: string): string => {
  const r = rig.cloud.machines.get(id)!;
  return computeFingerprint(r.signPub, r.boxPub);
};

/** A (genesis, holds a key), B (approved). */
async function pair(rig: Rig): Promise<{ A: Machine; B: Machine }> {
  const A = await machine(rig, 'A', 'Mac mini', { openai: VALUE('a1') });
  const B = await machine(rig, 'B', 'MacBook');
  await A.svc.enable();
  await B.svc.enable();
  await A.svc.sync();
  await A.svc.approve('B', fp(rig, 'B'));
  await B.svc.sync();
  return { A, B };
}

describe('KeysyncService (three in-process machines against a fake Cloud)', () => {
  let rig: Rig;
  beforeEach(() => { rig = newRig(); });
  afterEach(async () => {
    for (const h of rig.homes) await fs.rm(h, { recursive: true, force: true });
  });

  it('the first machine becomes genesis; a second one waits as pending and receives nothing', async () => {
    const A = await machine(rig, 'A', 'Mac mini', { openai: VALUE('a1') });
    const B = await machine(rig, 'B', 'MacBook');
    expect((await A.svc.enable()).state).toBe('active');
    expect((await B.svc.enable()).state).toBe('waiting');
    await A.svc.sync();
    const statusA = await A.svc.sync();
    expect(statusA.machines.find((m) => m.machineId === 'B')?.state).toBe('pending');
    expect(statusA.machines.find((m) => m.machineId === 'B')?.fingerprint).toBe(fp(rig, 'B'));
    await B.svc.sync();
    expect(await keyOf(B, 'openai')).toBeUndefined();
    const toB = rig.cloud.envelopes.filter((e) => e.envelope.to.machineId === 'B');
    expect(toB).toHaveLength(0);
    expect(rig.cloud.machines.size).toBe(2); // examined: both machine records
  });

  it('approve needs the right fingerprint, then B receives every key', async () => {
    const A = await machine(rig, 'A', 'Mac mini', { openai: VALUE('a1'), gemini: VALUE('g1') });
    const B = await machine(rig, 'B', 'MacBook');
    await A.svc.enable(); await B.svc.enable(); await A.svc.sync();
    await expect(A.svc.approve('B', 'AAAA-AAAA-AAAA-AAAA')).rejects.toThrow('fingerprint does not match');
    expect(rig.cloud.machines.get('B')?.state).toBe('pending');
    await A.svc.approve('B', fp(rig, 'B').toLowerCase().replace(/-/g, ' '));
    const status = await B.svc.sync();
    expect(status.state).toBe('active');
    expect(status.genesis?.deviceName).toBe('Mac mini');
    expect(await keyOf(B, 'openai')).toBe(VALUE('a1'));
    expect(await keyOf(B, 'gemini')).toBe(VALUE('g1'));
    expect((await fs.stat(path.join(B.home, 'settings.json'))).mode & 0o777).toBe(0o600);
  });

  it('a change and a delete on one machine reach the other, and nothing echoes back', async () => {
    const { A, B } = await pair(rig);
    await setKey(B, 'openai', VALUE('b2'));
    await B.svc.sync(); await A.svc.sync();
    expect(await keyOf(A, 'openai')).toBe(VALUE('b2'));
    const stored = rig.cloud.storedCount;
    await A.svc.sync(); await B.svc.sync();
    expect(rig.cloud.storedCount).toBe(stored); // the applied change was not sent back
    await setKey(A, 'openai', '');
    await A.svc.sync(); await B.svc.sync();
    expect(await keyOf(B, 'openai')).toBeUndefined();
    expect((await B.svc.status()).lastUpdatedFrom?.deviceName).toBe('Mac mini');
  });

  it('two machines that edit the same slot while apart converge on the higher counter', async () => {
    const { A, B } = await pair(rig);
    await setKey(A, 'openai', VALUE('from-A'));
    await setKey(B, 'openai', VALUE('from-B'));
    await setKey(B, 'openai', VALUE('from-B-2'));
    for (let i = 0; i < 2; i++) { await A.svc.sync(); await B.svc.sync(); }
    expect(await keyOf(A, 'openai')).toBe(await keyOf(B, 'openai'));
    expect(await keyOf(A, 'openai')).toBe(VALUE('from-B-2'));
  });

  it('a stale set cannot bring a deleted key back (tombstone)', async () => {
    const { A, B } = await pair(rig);
    await setKey(A, 'gemini', VALUE('g'));
    await A.svc.sync(); await B.svc.sync();
    await setKey(A, 'gemini', '');
    await A.svc.sync(); await B.svc.sync();
    expect(await keyOf(B, 'gemini')).toBeUndefined();
    const slots = JSON.parse(await fs.readFile(path.join(B.home, 'keysync', ACCT, 'slots.json'), 'utf8'));
    expect(slots['apiKeys.global.gemini'].deleted).toBe(true);
    expect(JSON.stringify(slots)).not.toContain('PLACEHOLDER');
  });

  it('local keys a join overwrites are kept (not lost) and local-only keys are adopted and sent', async () => {
    const A = await machine(rig, 'A', 'Mac mini', { openai: VALUE('a1') });
    const B = await machine(rig, 'B', 'MacBook', { openai: VALUE('b-old'), anthropic: VALUE('b-only') });
    await A.svc.enable(); await B.svc.enable(); await A.svc.sync();
    await A.svc.approve('B', fp(rig, 'B'));
    const status = await B.svc.sync();
    expect(await keyOf(B, 'openai')).toBe(VALUE('a1'));
    expect(status.replacedCount).toBe(1);
    const replaced = await fs.readFile(path.join(B.home, 'keysync', ACCT, 'replaced.json'), 'utf8');
    expect(replaced).toContain(VALUE('b-old'));
    expect((await fs.stat(path.join(B.home, 'keysync', ACCT, 'replaced.json'))).mode & 0o777).toBe(0o600);
    await A.svc.sync();
    expect(await keyOf(A, 'anthropic')).toBe(VALUE('b-only'));
  });

  it('replaced values: listed by provider and date only (never the value), restored as a normal edit that syncs, then gone from the list', async () => {
    const A = await machine(rig, 'A', 'Mac mini', { openai: VALUE('a1') });
    const B = await machine(rig, 'B', 'MacBook', { openai: VALUE('b-old') });
    await A.svc.enable(); await B.svc.enable(); await A.svc.sync();
    await A.svc.approve('B', fp(rig, 'B'));
    await B.svc.sync();
    const listed = await B.svc.listReplaced();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ provider: 'openai', scope: 'global' });
    expect(JSON.stringify(listed)).not.toContain(VALUE('b-old'));
    expect(Date.parse(listed[0].expiresAt) - Date.parse(listed[0].replacedAt)).toBe(7 * 24 * 3600_000);
    expect(await B.svc.restoreReplaced(['nope@x'])).toBe(0);
    expect(await B.svc.restoreReplaced([listed[0].id])).toBe(1);
    expect(await keyOf(B, 'openai')).toBe(VALUE('b-old'));
    expect(await B.svc.listReplaced()).toHaveLength(0);
    expect((await B.svc.status()).replacedCount).toBe(0);
    await B.svc.sync(); await A.svc.sync();
    expect(await keyOf(A, 'openai')).toBe(VALUE('b-old')); // restored value is a normal edit: the other machine gets it
    rig.clock.t += 8 * 24 * 3600_000;
    expect(await B.svc.listReplaced()).toHaveLength(0);
  });

  it('an entry past 7 days is neither listed nor restorable', async () => {
    const A = await machine(rig, 'A', 'Mac mini', { openai: VALUE('a1') });
    const B = await machine(rig, 'B', 'MacBook', { openai: VALUE('b-old') });
    await A.svc.enable(); await B.svc.enable(); await A.svc.sync();
    await A.svc.approve('B', fp(rig, 'B'));
    await B.svc.sync();
    const [entry] = await B.svc.listReplaced();
    rig.clock.t += 8 * 24 * 3600_000;
    expect(await B.svc.restoreReplaced([entry.id])).toBe(0);
    expect(await keyOf(B, 'openai')).toBe(VALUE('a1'));
  });

  it('a machine Cloud calls trusted but this machine does not (approver removed before it was seen) is listed in approvedByRemoved, not approvable (Cloud: not_pending)', async () => {
    const { A } = await pair(rig);
    const C = await machine(rig, 'C', 'iMac');
    await C.svc.enable();
    rig.cloud.machines.set('C', { ...rig.cloud.machines.get('C')!, state: 'trusted' });
    const before = await A.svc.sync();
    expect(before.approvedByRemoved).toEqual(['C']);
    expect(before.machines.find((m) => m.machineId === 'C')?.state).toBe('pending');
    await expect(A.svc.approve('C', fp(rig, 'C'))).rejects.toThrow(/no such pending machine/);
    await A.svc.revoke('C'); // the owner's way out: remove it, it turns key sync on again
    expect((await A.svc.status()).approvedByRemoved).toEqual([]);
  });

  it('a machine told "genesis exists" while no trusted machine is there says another machine already started sync', async () => {
    rig.cloud.machines.set('P', { machineId: 'P', deviceName: 'Mac P', signPub: 's', boxPub: 'b', keyId: 'k', state: 'pending', createdAt: '2026-01-01T00:00:01.000Z' });
    const Q = await machine(rig, 'Q', 'Mac Q');
    await Q.svc.enable();
    const status = await Q.svc.status();
    expect(status.state).toBe('waiting');
    expect(status.circleHint).toBe('started-elsewhere');
  });

  it('Cloud stores no plaintext value and no slot name from a full flow', async () => {
    const { A, B } = await pair(rig);
    await setKey(B, 'gemini', VALUE('g-b'));
    await B.svc.sync(); await A.svc.sync();
    const dump = rig.cloud.dump();
    expect(dump.length).toBeGreaterThan(0);
    expect(dump).not.toContain('PLACEHOLDER');
    expect(dump).not.toContain('apiKeys');
    expect(rig.cloud.storedCount).toBeGreaterThan(0);
  });

  describe('revocation', () => {
    it('a revoked machine is cut off; the others stop sealing to it', async () => {
      const { A, B } = await pair(rig);
      await A.svc.revoke('B');
      await setKey(A, 'gemini', VALUE('after-revoke'));
      await A.svc.sync();
      expect(rig.cloud.envelopes.filter((e) => e.envelope.to.machineId === 'B')).toHaveLength(0);
      expect(rig.cloud.machines.get('B')?.state).toBe('revoked');
      await B.svc.sync().catch(() => undefined);
      expect(await keyOf(B, 'gemini')).toBeUndefined();
    });

    it('a Cloud that hides the revocation cannot keep the other machines in the dark (direct signed envelope)', async () => {
      const { A, B } = await pair(rig);
      const C = await machine(rig, 'C', 'Laptop');
      await C.svc.enable(); await A.svc.sync();
      await A.svc.approve('C', fp(rig, 'C'));
      await C.svc.sync(); await B.svc.sync();
      rig.cloud.hostile.hideRevocations = true;
      await A.svc.revoke('C'); // A tells Cloud and sends B the signed revoke envelope
      await B.svc.sync();
      const status = await B.svc.sync();
      expect(status.machines.find((m) => m.machineId === 'C')?.state).toBe('revoked');
      await setKey(B, 'gemini', VALUE('after'));
      await B.svc.sync();
      expect(rig.cloud.envelopes.filter((e) => e.envelope.to.machineId === 'C')).toHaveLength(0);
      expect(await keyOf(C, 'gemini')).toBeUndefined();
    });

    it('turning sync off on a machine revokes it and forgets its key material', async () => {
      const { A, B } = await pair(rig);
      await B.svc.leave();
      await expect(fs.stat(path.join(B.home, 'keysync', ACCT))).rejects.toThrow();
      await A.svc.sync();
      expect((await A.svc.status()).machines.find((m) => m.machineId === 'B')?.state).toBe('revoked');
      expect(await keyOf(B, 'openai')).toBe(VALUE('a1')); // local provider keys stay
    });
  });

  describe('a hostile Cloud', () => {
    it('presenting a parallel circle stops sealing and applying (root pinning)', async () => {
      const { A, B } = await pair(rig);
      const E: Signer = { machineId: 'E', keys: generateMachineKeys() };
      const evil = createGenesis(ACCT, E, '2026-12-02T05:00:00.000Z');
      rig.cloud.hostile.presentMachines = (_for, real) => [
        ...real,
        { machineId: 'E', deviceName: 'Evil', signPub: E.keys.signPub, boxPub: E.keys.boxPub, keyId: computeKeyId(E.keys.signPub, E.keys.boxPub), state: 'trusted', certificate: evil.cert, logSeq: 0 },
      ];
      const status = await A.svc.sync();
      expect(status.state).toBe('circle-changed');
      const before = rig.cloud.storedCount;
      await setKey(A, 'gemini', VALUE('should-not-leave'));
      await A.svc.sync();
      expect(rig.cloud.storedCount).toBe(before);
      expect(rig.cloud.dump()).not.toContain(computeKeyId(E.keys.signPub, E.keys.boxPub) + '","to"');
      expect(B).toBeDefined();
    });

    it('withheld envelopes are noticed as a gap', async () => {
      const { A, B } = await pair(rig);
      rig.cloud.hostile.dropEnvelopesTo.add('B');
      await setKey(A, 'gemini', VALUE('g-lost'));
      await A.svc.sync();
      rig.cloud.hostile.dropEnvelopesTo.clear();
      await setKey(A, 'anthropic', VALUE('an-1'));
      await A.svc.sync(); await B.svc.sync();
      expect((await B.svc.status()).updatesMissing).toBe(true);
      expect(await keyOf(B, 'anthropic')).toBe(VALUE('an-1'));
    });

    it('a machine offline longer than the retention asks for a snapshot and gets it', async () => {
      const { A, B } = await pair(rig);
      await B.svc.sync();
      rig.cloud.hostile.dropEnvelopesTo.add('B');
      await setKey(A, 'gemini', VALUE('g-missed'));
      await A.svc.sync();
      rig.cloud.hostile.dropEnvelopesTo.clear();
      rig.clock.t += 31 * 24 * 3600_000;
      await B.svc.sync(); // sends a resync-request
      await A.svc.sync(); // answers with a snapshot
      await B.svc.sync();
      expect(await keyOf(B, 'gemini')).toBe(VALUE('g-missed'));
    });
  });

  it('envelopes that Cloud lists out of order (newest first) are all applied, in sender order, and acknowledged', async () => {
    const { A, B } = await pair(rig);
    await setKey(A, 'gemini', VALUE('g1')); await A.svc.sync();
    await setKey(A, 'gemini', VALUE('g2')); await A.svc.sync();
    await setKey(A, 'anthropic', VALUE('n1')); await A.svc.sync();
    rig.cloud.hostile.reverseFetch = true;
    const status = await B.svc.sync();
    expect(await keyOf(B, 'gemini')).toBe(VALUE('g2'));
    expect(await keyOf(B, 'anthropic')).toBe(VALUE('n1'));
    expect(status.updatesMissing).toBe(false);
    expect(rig.cloud.envelopes.filter((e) => e.envelope.to.machineId === 'B')).toHaveLength(0);
  });

  it('a jump in the sender sequence shows updates missing and sends a snapshot request', async () => {
    const { A, B } = await pair(rig);
    await setKey(A, 'gemini', VALUE('g1')); await A.svc.sync();
    const lost = rig.cloud.envelopes.findIndex((e) => e.envelope.to.machineId === 'B');
    rig.cloud.envelopes.splice(lost, 1); // Cloud lost one envelope
    await setKey(A, 'anthropic', VALUE('n1')); await A.svc.sync();
    const before = rig.cloud.envelopes.filter((e) => e.envelope.to.machineId === 'A').length;
    const status = await B.svc.sync();
    expect(status.updatesMissing).toBe(true);
    expect(rig.cloud.envelopes.filter((e) => e.envelope.to.machineId === 'A').length).toBeGreaterThan(before);
    await A.svc.sync(); // A answers the request with a snapshot
    expect((await B.svc.sync()).updatesMissing).toBe(false);
    expect(await keyOf(B, 'gemini')).toBe(VALUE('g1'));
  });

  it('more envelopes than one page are all read in one poll', async () => {
    const { A, B } = await pair(rig);
    for (let i = 0; i < 55; i++) { await setKey(A, 'gemini', VALUE(`g${i}`)); await A.svc.sync(); }
    await B.svc.sync();
    expect(await keyOf(B, 'gemini')).toBe(VALUE('g54'));
    expect(rig.cloud.envelopes.filter((e) => e.envelope.to.machineId === 'B')).toHaveLength(0);
  });

  it('a machine that joins later reaches the same trust whatever order Cloud lists the records in', async () => {
    const { A, B } = await pair(rig);
    const C = await machine(rig, 'C', 'iMac');
    await C.svc.enable();
    await B.svc.sync();
    await B.svc.approve('C', fp(rig, 'C')); // C is approved by B, not by genesis
    rig.cloud.hostile.presentMachines = (_who, real) => [...real].reverse();
    const status = await C.svc.sync();
    expect(status.state).toBe('active');
    expect(status.machines.filter((m) => m.state !== 'pending').map((m) => m.machineId).sort()).toEqual(['A', 'B', 'C']);
    void A;
  });

  it('one refused recipient does not stop the others: the batch is retried per envelope and only the refused one is dropped', async () => {
    const { A, B } = await pair(rig);
    const C = await machine(rig, 'C', 'iMac');
    await C.svc.enable(); await A.svc.sync();
    await A.svc.approve('C', fp(rig, 'C'));
    await B.svc.sync(); await C.svc.sync();
    rig.cloud.machines.set('C', { ...rig.cloud.machines.get('C')!, state: 'revoked' }); // Cloud-side removal A has not heard of
    await setKey(A, 'gemini', VALUE('g-after'));
    await A.svc.sync(); await B.svc.sync();
    expect(await keyOf(B, 'gemini')).toBe(VALUE('g-after'));
    const box = JSON.parse(await fs.readFile(path.join(A.home, 'keysync', ACCT, 'outbox.json'), 'utf8').catch(() => '{"envelopes":[]}'));
    expect(box.envelopes).toHaveLength(0);
  });

  it('a device name Cloud would clean (control characters, spaces, 100 characters) still registers: the proof signs the cleaned name', async () => {
    const A = await machine(rig, 'A', ` Mac\u0007 mini ${'x'.repeat(100)}`);
    await expect(A.svc.enable()).resolves.toBeDefined();
    expect(rig.cloud.machines.get('A')?.deviceName).toHaveLength(80);
  });

  it('revoking a machine Cloud already shows as revoked is recorded, not an error', async () => {
    const { A } = await pair(rig);
    rig.cloud.machines.set('B', { ...rig.cloud.machines.get('B')!, state: 'revoked' });
    await expect(A.svc.revoke('B')).resolves.toBeDefined();
    expect(rig.cloud.lastRevokeResult).toEqual({ recorded: true, duplicate: false, stateChanged: false });
    expect(rig.cloud.machines.get('B')?.revocations).toHaveLength(1);
  });

  it('every revocation in a machine\'s list is checked, not only the first (a forged one in front does not hide the real one)', async () => {
    const { A } = await pair(rig);
    const C = await machine(rig, 'C', 'iMac');
    await C.svc.enable(); await A.svc.sync();
    await A.svc.approve('C', fp(rig, 'C'));
    await C.svc.sync();
    rig.cloud.hostile.dropEnvelopesTo.add('C'); // C learns about the revocation only from the record list
    await A.svc.revoke('B');
    rig.cloud.hostile.presentMachines = (_who, real) => real.map((m) => {
      const real1 = m.revocations?.[0];
      if (m.machineId !== 'B' || !real1) return m;
      return { ...m, revocations: [{ ...real1, sig: Buffer.from('forged-signature-bytes-forged-signature-bytes-forged-signature-bytes!!').toString('base64') }, real1] };
    });
    const status = await C.svc.sync();
    expect(status.machines.find((m) => m.machineId === 'B')?.state).toBe('revoked');
  });

  it('stolen B revokes C first; C (now revoked at Cloud) still gets its revocation of B recorded, and a machine that joins later sees both sides', async () => {
    const { A, B } = await pair(rig);
    const C = await machine(rig, 'C', 'iMac');
    await C.svc.enable(); await A.svc.sync();
    rig.clock.t += 60_000; // C is approved a minute after B
    await A.svc.approve('C', fp(rig, 'C'));
    await B.svc.sync(); await C.svc.sync();
    await B.svc.revoke('C'); // B is approved earlier than C
    expect(rig.cloud.machines.get('C')?.state).toBe('revoked');
    await C.svc.revoke('B'); // C has not heard yet and revokes B back
    expect(rig.cloud.lastRevokeResult).toEqual({ recorded: true, duplicate: false, stateChanged: false });
    expect(rig.cloud.machines.get('B')?.state).toBe('trusted'); // an untrusted record does not cut B off in Cloud
    expect(rig.cloud.machines.get('B')?.revocations).toHaveLength(1);
    expect(rig.cloud.machines.get('C')?.revocations).toHaveLength(1);
    const D = await machine(rig, 'D', 'iPad');
    await D.svc.enable();
    await A.svc.sync(); await A.svc.approve('D', fp(rig, 'D'));
    const status = await D.svc.sync();
    // both revocations reach D through the list: the earlier-approved B stands, C is removed
    expect(status.machines.find((m) => m.machineId === 'B')?.state).toBe('trusted');
    expect(status.machines.find((m) => m.machineId === 'C')?.state).toBe('revoked');
  });

  it('a Cloud outage never blocks a local save; the change is sent on the next poll', async () => {
    const { A, B } = await pair(rig);
    const real = rig.cloud.as('A');
    let down = true;
    const flaky = { ...real, postEnvelopes: async (e: Parameters<typeof real.postEnvelopes>[0]) => { if (down) throw new Error('offline'); return real.postEnvelopes(e); } };
    (A.svc as unknown as { deps: { cloud: unknown } }).deps.cloud = flaky;
    await expect(setKey(A, 'gemini', VALUE('g-outage'))).resolves.toBeDefined();
    await A.svc.sync();
    expect(await keyOf(A, 'gemini')).toBe(VALUE('g-outage'));
    expect(rig.cloud.envelopes.filter((e) => e.envelope.to.machineId === 'B')).toHaveLength(0);
    down = false;
    await A.svc.sync(); await B.svc.sync();
    expect(await keyOf(B, 'gemini')).toBe(VALUE('g-outage'));
  });

  it('key material is stored 0700/0600 and a wider mode is repaired on start', async () => {
    const { A } = await pair(rig);
    const dir = path.join(A.home, 'keysync', ACCT);
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(path.join(dir, 'machine-keys.json'))).mode & 0o777).toBe(0o600);
    await fs.chmod(path.join(dir, 'machine-keys.json'), 0o644);
    const again = new KeysyncService({ ...(A.svc as unknown as { deps: ConstructorParameters<typeof KeysyncService>[0] }).deps });
    await again.start();
    again.stop();
    expect((await fs.stat(path.join(dir, 'machine-keys.json'))).mode & 0o777).toBe(0o600);
  });

  describe('no value in logs, errors or status', () => {
    const leaks = (text: string): boolean => text.includes('PLACEHOLDER');

    it('a full flow, a failing path and the status output carry no value', async () => {
      const { A, B } = await pair(rig);
      await setKey(B, 'gemini', VALUE('g-log'));
      await B.svc.sync(); await A.svc.sync();
      // failing paths
      rig.cloud.hostile.dropEnvelopesTo.add('A');
      await setKey(B, 'anthropic', VALUE('an-log'));
      await B.svc.sync(); await A.svc.sync();
      await A.svc.approve('Z', 'AAAA').catch((e: Error) => rig.logs.push(e.message));
      await A.svc.approve('B', 'AAAA-AAAA-AAAA-AAAA').catch((e: Error) => rig.logs.push(e.message));
      const status = JSON.stringify(await A.svc.status());
      expect(rig.logs.length).toBeGreaterThan(5);
      expect(leaks(rig.logs.join('\n'))).toBe(false);
      expect(leaks(status)).toBe(false);
    });

    it('negative control: the detector does fail when a value is logged', async () => {
      const { A } = await pair(rig);
      rig.logs.push(`oops ${(await A.settings.getSettings()).apiKeys?.global?.openai}`);
      expect(leaks(rig.logs.join('\n'))).toBe(true);
    });
  });
});
