import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { KeysyncKeyStore } from './keysync-keystore.js';

const mode = async (p: string): Promise<number> => (await fs.stat(p)).mode & 0o777;

describe('KeysyncKeyStore', () => {
  let home: string;
  let store: KeysyncKeyStore;
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'keysync-store-'));
    store = new KeysyncKeyStore(home, 'acct-1');
  });
  afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

  it('refuses an account id that could escape the directory', () => {
    for (const bad of ['../x', 'a/b', '', 'a b', '.', '..', 'x'.repeat(200)]) expect(() => new KeysyncKeyStore(home, bad)).toThrow('invalid account id');
  });

  it('creates keys once, with directory 0700 and file 0600 whatever the umask', async () => {
    const old = process.umask(0o000);
    try {
      const a = await store.loadOrCreateKeys();
      expect(a.created).toBe(true);
      const b = await store.loadOrCreateKeys();
      expect(b.created).toBe(false);
      expect(b.keys).toEqual(a.keys);
      expect(await mode(store.dir)).toBe(0o700);
      expect(await mode(path.join(store.dir, 'machine-keys.json'))).toBe(0o600);
    } finally { process.umask(old); }
  });

  it('round trips pin, slots and state', async () => {
    await store.savePin({ accountId: 'acct-1', genesisMachineId: 'G', genesisKeyId: 'k', chain: [] });
    await store.saveSlots({ s: { counter: 2, by: 'm' } });
    expect((await store.loadPin())?.genesisMachineId).toBe('G');
    expect(await store.loadSlots()).toEqual({ s: { counter: 2, by: 'm' } });
    expect(await store.loadState()).toEqual({ sendSeq: {}, recvSeq: {} });
  });

  it('send counters are strictly increasing and persisted before use', async () => {
    expect(await store.nextSendSeq('B')).toBe(1);
    expect(await store.nextSendSeq('B')).toBe(2);
    expect(await store.nextSendSeq('C')).toBe(1);
    await expect(new KeysyncKeyStore(home, 'acct-1').nextSendSeq('B')).resolves.toBe(3);
  });

  it('repairs a wider mode and reports what it examined', async () => {
    await store.loadOrCreateKeys();
    await store.saveSlots({});
    await fs.chmod(path.join(store.dir, 'machine-keys.json'), 0o644);
    await fs.chmod(store.dir, 0o755);
    const r = await store.verifyAndRepairModes();
    expect(r.examined).toBe(3);
    expect(r.repaired.sort()).toEqual(['.', 'machine-keys.json']);
    expect(await mode(path.join(store.dir, 'machine-keys.json'))).toBe(0o600);
    expect((await store.verifyAndRepairModes()).repaired).toEqual([]);
  });

  it('keeps replaced values for 7 days, then deletes them', async () => {
    const t0 = Date.parse('2026-12-02T00:00:00.000Z');
    await store.addReplaced([{ slot: 'apiKeys.global.openai', value: 'PLACEHOLDER-old', replacedAt: new Date(t0).toISOString() }], t0);
    expect(await store.loadReplaced(t0 + 6 * 86400_000)).toHaveLength(1);
    expect(await mode(path.join(store.dir, 'replaced.json'))).toBe(0o600);
    expect(await store.loadReplaced(t0 + 7 * 86400_000 + 1)).toHaveLength(0);
    expect(await fs.readFile(path.join(store.dir, 'replaced.json'), 'utf8')).not.toContain('PLACEHOLDER');
  });

  it('destroy removes everything', async () => {
    await store.loadOrCreateKeys();
    await store.destroy();
    await expect(fs.stat(store.dir)).rejects.toThrow();
    expect(await store.loadKeys()).toBeNull();
  });
});
