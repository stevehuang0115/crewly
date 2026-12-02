import type { ApiKeysSettings } from '../../types/settings.types.js';
import { applyChangeToApiKeys, diffApiKeys, isValidChange, parseSlot, SlotStore, slotName } from './keysync-slots.js';
import { canonical } from './keysync-crypto.js';
import { SecretString } from './secret-string.js';
import type { SlotChange } from './keysync.types.js';

const set = (slot: string, v: string, counter: number, by: string, source?: 'global' | 'custom'): SlotChange =>
  ({ slot, op: 'set', value: new SecretString(v), counter, by, ...(source ? { source } : {}) });
const del = (slot: string, counter: number, by: string): SlotChange => ({ slot, op: 'delete', counter, by });

describe('parseSlot', () => {
  it.each([
    ['apiKeys.global.anthropic', { section: 'global', provider: 'anthropic' }],
    ['apiKeys.runtimeOverrides.gemini-cli.gemini', { section: 'runtimeOverrides', name: 'gemini-cli', provider: 'gemini' }],
    ['apiKeys.skillOverrides.nano-banana-image.openai', { section: 'skillOverrides', name: 'nano-banana-image', provider: 'openai' }],
  ])('accepts %s', (slot, expected) => expect(parseSlot(slot)).toEqual(expected));

  it.each([
    'apiKeys.global.unknown', 'apiKeys.global', 'general.global.openai', 'apiKeys.runtimeOverrides.__proto__.openai',
    'apiKeys.runtimeOverrides.constructor.openai', 'apiKeys.runtimeOverrides.a.b.openai', 'apiKeys.skillOverrides..openai', '',
  ])('rejects %p', (slot) => expect(parseSlot(slot)).toBeNull());
});

describe('diffApiKeys', () => {
  const base: ApiKeysSettings = {
    global: { anthropic: 'PLACEHOLDER-a' },
    runtimeOverrides: { 'gemini-cli': { gemini: { key: 'PLACEHOLDER-g', source: 'custom' } } },
  };

  it('makes nothing for equal values (no echo)', () => {
    expect(diffApiKeys(base, structuredClone(base))).toEqual({ changes: [], skipped: 0 });
  });

  it('detects set, change and delete on all three section kinds', () => {
    const after: ApiKeysSettings = {
      global: { anthropic: 'PLACEHOLDER-a2', openai: 'PLACEHOLDER-o' },
      skillOverrides: { 'x-skill': { deepseek: { key: 'PLACEHOLDER-d', source: 'global' } } },
    };
    const { changes } = diffApiKeys(base, after);
    const by = Object.fromEntries(changes.map((c) => [c.slot, c.op]));
    expect(by).toEqual({
      'apiKeys.global.anthropic': 'set',
      'apiKeys.global.openai': 'set',
      'apiKeys.skillOverrides.x-skill.deepseek': 'set',
      'apiKeys.runtimeOverrides.gemini-cli.gemini': 'delete',
    });
  });

  it('detects a source-only change on an override', () => {
    const after = structuredClone(base);
    after.runtimeOverrides!['gemini-cli'].gemini!.source = 'global';
    expect(diffApiKeys(base, after).changes).toHaveLength(1);
  });

  it('treats an emptied key as a delete', () => {
    const { changes } = diffApiKeys(base, { global: { anthropic: '' }, runtimeOverrides: base.runtimeOverrides });
    expect(changes).toEqual([{ slot: 'apiKeys.global.anthropic', op: 'delete' }]);
  });

  it('skips a runtime name it could not sync and counts it', () => {
    const r = diffApiKeys(undefined, { global: {}, runtimeOverrides: { 'a.b': { openai: { key: 'PLACEHOLDER', source: 'custom' } } } });
    expect(r).toEqual({ changes: [], skipped: 1 });
  });

  it('keeps values wrapped so they do not print', () => {
    const { changes } = diffApiKeys(undefined, base);
    expect(JSON.stringify(changes)).not.toContain('PLACEHOLDER');
  });
});

describe('isValidChange', () => {
  it('rejects bad slot, counter, op, value and missing source on an override', () => {
    expect(isValidChange(set('apiKeys.global.openai', 'PLACEHOLDER', 1, 'm'))).toBe(true);
    expect(isValidChange(set('apiKeys.global.nope', 'PLACEHOLDER', 1, 'm'))).toBe(false);
    expect(isValidChange(set('apiKeys.global.openai', 'PLACEHOLDER', -1, 'm'))).toBe(false);
    expect(isValidChange(set('apiKeys.global.openai', 'PLACEHOLDER', 1.5, 'm'))).toBe(false);
    expect(isValidChange(set('apiKeys.global.openai', '', 1, 'm'))).toBe(false);
    expect(isValidChange(set('apiKeys.global.openai', 'x'.repeat(5000), 1, 'm'))).toBe(false);
    expect(isValidChange(set('apiKeys.runtimeOverrides.r.openai', 'PLACEHOLDER', 1, 'm'))).toBe(false);
    expect(isValidChange(set('apiKeys.runtimeOverrides.r.openai', 'PLACEHOLDER', 1, 'm', 'custom'))).toBe(true);
    expect(isValidChange({ slot: 'apiKeys.global.openai', op: 'set', counter: 1, by: 'm' })).toBe(false);
    expect(isValidChange(del('apiKeys.global.openai', 1, 'm'))).toBe(true);
    expect(isValidChange({ ...del('apiKeys.global.openai', 1, 'm'), op: 'merge' as never })).toBe(false);
  });
});

describe('applyChangeToApiKeys', () => {
  it('sets and deletes without mutating the input, and prunes empty buckets', () => {
    const start: ApiKeysSettings = { global: {} };
    const s1 = applyChangeToApiKeys(start, set('apiKeys.runtimeOverrides.r.gemini', 'PLACEHOLDER-1', 1, 'm', 'custom'));
    expect(start).toEqual({ global: {} });
    expect(s1.runtimeOverrides).toEqual({ r: { gemini: { key: 'PLACEHOLDER-1', source: 'custom' } } });
    const s2 = applyChangeToApiKeys(s1, del('apiKeys.runtimeOverrides.r.gemini', 2, 'm'));
    expect(s2.runtimeOverrides).toBeUndefined();
    const s3 = applyChangeToApiKeys(s2, set('apiKeys.global.openai', 'PLACEHOLDER-2', 3, 'm'));
    expect(s3.global).toEqual({ openai: 'PLACEHOLDER-2' });
  });

  it('ignores an invalid slot', () => {
    const start: ApiKeysSettings = { global: { openai: 'PLACEHOLDER' } };
    expect(applyChangeToApiKeys(start, set('apiKeys.global.zzz', 'x', 1, 'm'))).toBe(start);
  });

  it('does not pollute the prototype', () => {
    applyChangeToApiKeys({ global: {} }, set('apiKeys.runtimeOverrides.__proto__.openai', 'PLACEHOLDER', 1, 'm', 'custom'));
    expect(({} as Record<string, unknown>).openai).toBeUndefined();
  });
});

describe('SlotStore', () => {
  it('counter is one above every counter seen', () => {
    const s = new SlotStore();
    expect(s.nextCounter()).toBe(1);
    s.record({ slot: 'a', op: 'set', counter: 93, by: 'm' });
    expect(s.nextCounter()).toBe(94);
  });

  it('higher counter wins; ties go to the higher machine id; a stale set cannot undo a delete', () => {
    const s = new SlotStore();
    s.record({ slot: 'x', op: 'delete', counter: 5, by: 'm1' });
    expect(s.wins('x', 4, 'm9')).toBe(false);
    expect(s.wins('x', 5, 'm0')).toBe(false);
    expect(s.wins('x', 5, 'm2')).toBe(true);
    expect(s.wins('x', 6, 'm0')).toBe(true);
    expect(s.get('x')?.deleted).toBe(true);
  });

  it('stores no values and round trips through JSON', () => {
    const s = new SlotStore();
    s.accept([set('apiKeys.global.openai', 'PLACEHOLDER-secret', 3, 'm')]);
    const json = JSON.stringify(s);
    expect(json).not.toContain('PLACEHOLDER');
    expect(new SlotStore(JSON.parse(json)).get('apiKeys.global.openai')).toEqual({ counter: 3, by: 'm' });
  });

  it('every delivery order converges on the same final state (all permutations)', () => {
    const ops: SlotChange[] = [
      set('apiKeys.global.openai', 'PLACEHOLDER-A', 3, 'mA'),
      set('apiKeys.global.openai', 'PLACEHOLDER-B', 3, 'mB'),
      del('apiKeys.global.openai', 2, 'mC'),
      set('apiKeys.global.gemini', 'PLACEHOLDER-G', 1, 'mA'),
      del('apiKeys.global.gemini', 4, 'mB'),
    ];
    const perms = (a: SlotChange[]): SlotChange[][] =>
      a.length <= 1 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p]));
    const finals = new Set<string>();
    let checked = 0;
    for (const order of perms(ops)) {
      let keys: ApiKeysSettings | undefined = { global: {} };
      const store2 = new SlotStore();
      for (const c of order) if (store2.wins(c.slot, c.counter, c.by)) { store2.record(c); keys = applyChangeToApiKeys(keys, c); }
      finals.add(canonical({ keys, slots: store2.toJSON() }));
      checked++;
    }
    expect(checked).toBe(120);
    expect(finals.size).toBe(1);
    expect([...finals][0]).toContain('PLACEHOLDER-B');
  });

  it('slotName builds what parseSlot reads', () => {
    expect(parseSlot(slotName('skillOverrides', 'openai', 'sk'))).toEqual({ section: 'skillOverrides', name: 'sk', provider: 'openai' });
  });
});
