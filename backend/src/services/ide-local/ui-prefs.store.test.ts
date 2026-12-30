import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { IDE_LOCAL_CONSTANTS } from '../../constants.js';
import { UiPrefsError, UiPrefsStore, validateUiPrefs } from './ui-prefs.store.js';

describe('UiPrefsStore', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-local-prefs-'));
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('reads an empty document at version 0 before anything is stored', async () => {
    expect(await new UiPrefsStore(home).get()).toEqual({ prefs: {}, version: 0, updatedAt: null });
  });

  it('stores a document in CREWLY_HOME and bumps the version', async () => {
    const store = new UiPrefsStore(home, () => new Date('2026-12-26T10:00:00Z'));
    const saved = await store.put({ 'menu.pins': ['home'] }, 0);
    expect(saved).toEqual({ prefs: { 'menu.pins': ['home'] }, version: 1, updatedAt: '2026-12-26T10:00:00.000Z' });
    expect(await new UiPrefsStore(home).get()).toEqual(saved);
    expect(fs.existsSync(path.join(home, IDE_LOCAL_CONSTANTS.HOME_DIR, IDE_LOCAL_CONSTANTS.UI_PREFS_FILE))).toBe(true);
    expect((await store.put({ theme: 'dark' }, 1)).version).toBe(2);
  });

  it('answers a stale version with a conflict carrying the current document', async () => {
    const store = new UiPrefsStore(home);
    await store.put({ a: 1 }, 0);
    await expect(store.put({ a: 2 }, 0)).rejects.toMatchObject({ status: 409, code: 'version_conflict', current: { prefs: { a: 1 }, version: 1 } });
  });

  it('lets only one of two racing writers win', async () => {
    const store = new UiPrefsStore(home);
    const results = await Promise.allSettled([store.put({ a: 1 }, 0), store.put({ a: 2 }, 0)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await store.get()).version).toBe(1);
  });

  it('refuses a bad document as the Cloud does', async () => {
    const store = new UiPrefsStore(home);
    await expect(store.put({ a: 1 }, -1)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    await expect(store.put([], 0)).rejects.toMatchObject({ status: 400, code: 'invalid_prefs' });
    await expect(store.put({ 'Bad Key': 1 }, 0)).rejects.toMatchObject({ status: 400, code: 'invalid_key' });
    expect(() => validateUiPrefs({ big: 'x'.repeat(IDE_LOCAL_CONSTANTS.UI_PREFS_MAX_BYTES) })).toThrow(UiPrefsError);
  });
});
