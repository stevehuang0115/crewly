import { computeKeyId, envelopeSigBytes, generateMachineKeys, signBytes } from './keysync-crypto.js';
import { chunkChanges, createEnvelope, decodeChanges, encodeChanges, openEnvelope, type ReceiverIdentity } from './keysync-envelope.js';
import { SecretString } from './secret-string.js';
import { approveMachine, createGenesis, evaluateTrust, revokeMachine, type Signer } from './keysync-trust.js';
import type { Envelope, LogRecord, SlotChange } from './keysync.types.js';

const ACCT = 'acct-1';
const mk = (id: string): Signer => ({ machineId: id, keys: generateMachineKeys() });
const kid = (m: Signer): string => computeKeyId(m.keys.signPub, m.keys.boxPub);
const G = mk('G'); const A = mk('A'); const B = mk('B');
const genesis = createGenesis(ACCT, G, '2026-12-01T00:00:00.000Z');
const pubOf = (m: Signer) => ({ machineId: m.machineId, signPub: m.keys.signPub, boxPub: m.keys.boxPub });
const log: LogRecord[] = [
  { kind: 'cert', cert: genesis.cert },
  { kind: 'cert', cert: approveMachine(ACCT, G, pubOf(A), 0, '2026-12-02T00:00:00.000Z') },
  { kind: 'cert', cert: approveMachine(ACCT, G, pubOf(B), 0, '2026-12-03T00:00:00.000Z') },
];
const trust = evaluateTrust(log, genesis.pin);
const me = (m: Signer): ReceiverIdentity => ({ accountId: ACCT, machineId: m.machineId, keyId: kid(m), boxPriv: m.keys.boxPriv, boxPub: m.keys.boxPub });
const sender = (m: Signer) => ({ machineId: m.machineId, keyId: kid(m), signPriv: m.keys.signPriv });
const to = (m: Signer) => ({ machineId: m.machineId, keyId: kid(m), boxPub: m.keys.boxPub });
const change = (slot: string, v: string, counter = 1, source?: 'custom'): SlotChange =>
  ({ slot, op: 'set', value: new SecretString(v), counter, by: 'A', ...(source ? { source } : {}) });
const mkEnv = (seq = 1, changes: SlotChange[] = [change('apiKeys.global.openai', 'PLACEHOLDER-1')]): Envelope =>
  createEnvelope({ accountId: ACCT, from: sender(A), to: to(B), seq, body: { type: 'apply', changes } });

describe('keysync-envelope', () => {
  it('round trips changes, including an override with its source and a delete', () => {
    const env = mkEnv(1, [
      change('apiKeys.global.openai', 'PLACEHOLDER-1'),
      change('apiKeys.runtimeOverrides.r.gemini', 'PLACEHOLDER-2', 2, 'custom'),
      { slot: 'apiKeys.global.gemini', op: 'delete', counter: 3, by: 'A' },
    ]);
    const r = openEnvelope(env, me(B), trust, 0);
    expect(r.ok).toBe(true);
    if (!r.ok || r.body.type !== 'apply') throw new Error('unexpected');
    expect(r.from).toBe('A');
    expect(r.seq).toBe(1);
    expect(r.body.changes.map((c) => [c.slot, c.op, c.source, c.value?.reveal()])).toEqual([
      ['apiKeys.global.openai', 'set', undefined, 'PLACEHOLDER-1'],
      ['apiKeys.runtimeOverrides.r.gemini', 'set', 'custom', 'PLACEHOLDER-2'],
      ['apiKeys.global.gemini', 'delete', undefined, undefined],
    ]);
  });

  it('keeps the slot name and value out of the envelope Cloud sees', () => {
    const text = JSON.stringify(mkEnv());
    expect(text).not.toContain('PLACEHOLDER');
    expect(text).not.toContain('apiKeys');
    expect(text).not.toContain('openai');
  });

  it('opens a revoke envelope sent straight to a machine', () => {
    const revocation = revokeMachine(ACCT, G, 'B', 0, '2026-12-04T00:00:00.000Z');
    const env = createEnvelope({ accountId: ACCT, from: sender(G), to: to(A), seq: 1, body: { type: 'revoke', revocation } });
    const r = openEnvelope(env, me(A), trust, 0);
    expect(r.ok && r.body.type === 'revoke' && r.body.revocation.payload.revoke).toBe('B');
  });

  it('opens a resync request', () => {
    const env = createEnvelope({ accountId: ACCT, from: sender(A), to: to(B), seq: 1, body: { type: 'resync-request' } });
    expect(openEnvelope(env, me(B), trust, 0)).toMatchObject({ ok: true, body: { type: 'resync-request' } });
  });

  const reject = (env: Envelope, who = B, t = trust, last = 0): string => {
    const r = openEnvelope(env, me(who), t, last);
    return r.ok ? 'accepted' : r.reason;
  };

  it('rejects, with a reason: wrong version, account, recipient machine and recipient key', () => {
    expect(reject({ ...mkEnv(), v: 2 })).toBe('unknown-version');
    expect(reject({ ...mkEnv(), accountId: 'other' })).toBe('wrong-account');
    expect(reject(mkEnv(), A)).toBe('wrong-recipient');
    expect(reject({ ...mkEnv(), to: { ...mkEnv().to, keyId: 'ffffffffffffffff' } })).toBe('wrong-recipient');
  });

  it('rejects a sender that is not trusted, revoked, or whose key id differs', () => {
    const stranger = mk('S');
    const env = createEnvelope({ accountId: ACCT, from: sender(stranger), to: to(B), seq: 1, body: { type: 'resync-request' } });
    expect(reject(env)).toBe('sender-not-trusted');
    const revokedTrust = evaluateTrust([...log, { kind: 'revoke', revocation: revokeMachine(ACCT, G, 'A', 0, '2026-12-04T00:00:00.000Z') }], genesis.pin);
    expect(reject(mkEnv(), B, revokedTrust)).toBe('sender-not-trusted');
    expect(reject({ ...mkEnv(), from: { machineId: 'A', keyId: 'ffffffffffffffff' } })).toBe('sender-not-trusted');
  });

  it('checks the signature before it decrypts: a tampered ciphertext is a signature failure', () => {
    const env = mkEnv();
    const ct = Buffer.from(env.ct, 'base64'); ct[0] ^= 1;
    expect(reject({ ...env, ct: ct.toString('base64') })).toBe('bad-signature');
    expect(reject({ ...env, seq: env.seq + 1 })).toBe('bad-signature');
  });

  it('a validly signed envelope that is sealed to another key cannot be decrypted', () => {
    const env = createEnvelope({ accountId: ACCT, from: sender(A), to: { ...to(B), boxPub: mk('X').keys.boxPub }, seq: 1, body: { type: 'resync-request' } });
    expect(reject(env)).toBe('cannot-decrypt');
  });

  it('drops a replayed or reordered sequence number', () => {
    expect(reject(mkEnv(5), B, trust, 5)).toBe('replay');
    expect(reject(mkEnv(4), B, trust, 5)).toBe('replay');
    expect(reject(mkEnv(6), B, trust, 5)).toBe('accepted');
  });

  it('a validly signed envelope with a short tag or a long iv is rejected as undecryptable', () => {
    const env = mkEnv();
    const resign = (patch: Partial<Envelope>): Envelope => {
      const e = { ...env, ...patch };
      const header = { v: e.v, id: e.id, type: e.type, accountId: e.accountId, from: e.from, to: e.to, seq: e.seq, createdAt: e.createdAt, eph: e.eph };
      return { ...e, sig: signBytes(A.keys.signPriv, envelopeSigBytes(header, { eph: e.eph, iv: e.iv, ct: e.ct, tag: e.tag })) };
    };
    const short = Buffer.from(env.tag, 'base64').subarray(0, 8).toString('base64');
    const long = Buffer.concat([Buffer.from(env.iv, 'base64'), Buffer.alloc(4)]).toString('base64');
    expect(reject(resign({ tag: short }))).toBe('cannot-decrypt');
    expect(reject(resign({ iv: long }))).toBe('cannot-decrypt');
    expect(reject(resign({}))).toBe('accepted');
  });

  it('a set value whose source is missing or not exactly global or custom is rejected', () => {
    const mk = (source: unknown): Buffer => Buffer.from(JSON.stringify({ changes: [{ slot: 'apiKeys.runtimeOverrides.r.openai', op: 'set', value: { key: 'PLACEHOLDER', source }, counter: 1, by: 'm' }] }));
    expect(decodeChanges(mk('custom'))).not.toBeNull();
    expect(decodeChanges(mk('global'))).not.toBeNull();
    for (const bad of [undefined, 'Custom', 'other', '', 5, null]) expect(decodeChanges(mk(bad))).toBeNull();
  });

  it('rejects a body that is not valid changes', () => {
    expect(decodeChanges(Buffer.from('not json'))).toBeNull();
    expect(decodeChanges(Buffer.from('{"changes":[{"slot":"a","op":"set","counter":1,"by":"m"}]}'))).toBeNull();
    expect(decodeChanges(Buffer.from('{"changes":[{"slot":"a","op":"merge","counter":1,"by":"m"}]}'))).toBeNull();
    expect(decodeChanges(Buffer.from(JSON.stringify({ changes: Array.from({ length: 201 }, () => ({ slot: 'a', op: 'delete', counter: 1, by: 'm' })) })))).toBeNull();
  });

  it('refuses to build an envelope above the size cap', () => {
    expect(() => mkEnv(1, [change('apiKeys.global.openai', 'x'.repeat(7000))])).toThrow();
  });

  it('chunkChanges keeps every group within one envelope', () => {
    const many = Array.from({ length: 60 }, (_, i) => change(`apiKeys.runtimeOverrides.r${i}.openai`, 'PLACEHOLDER-' + 'v'.repeat(200), i + 1, 'custom'));
    const groups = chunkChanges(many);
    expect(groups.length).toBeGreaterThan(1);
    expect(groups.flat()).toHaveLength(60);
    for (const g of groups) expect(() => mkEnv(1, g)).not.toThrow();
    expect(encodeChanges(many).length).toBeGreaterThan(4096);
  });
});
