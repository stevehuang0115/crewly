/**
 * Slots of key sync: which settings leaf a change is about, how a change is
 * detected, how conflicts resolve (last change wins by counter) and how a
 * change is applied. Values stay in {@link SecretString} inside this module.
 *
 * @module services/keysync/keysync-slots
 */

import { API_KEY_PROVIDERS, type ApiKeyConfig, type ApiKeysSettings } from '../../types/settings.types.js';
import { KEYSYNC_CONSTANTS as K } from '../../constants.js';
import { SecretString } from './secret-string.js';
import type { SlotChange, SlotRecord } from './keysync.types.js';

const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FORBIDDEN_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_VALUE_LENGTH = 4096;

/** A parsed slot name. */
export interface ParsedSlot {
  section: 'global' | 'runtimeOverrides' | 'skillOverrides';
  name?: string;
  provider: (typeof API_KEY_PROVIDERS)[number];
}

/**
 * Parse and validate a slot name received from a peer.
 *
 * @param slot - For example `apiKeys.global.anthropic`
 * @returns The parts, or null when the name is not a valid slot
 */
export function parseSlot(slot: string): ParsedSlot | null {
  const parts = slot.split('.');
  if (parts[0] !== K.SLOT_ROOT) return null;
  const provider = parts[parts.length - 1] as ParsedSlot['provider'];
  if (!API_KEY_PROVIDERS.includes(provider)) return null;
  if (parts[1] === 'global' && parts.length === 3) return { section: 'global', provider };
  if ((parts[1] === 'runtimeOverrides' || parts[1] === 'skillOverrides') && parts.length === 4) {
    const name = parts[2];
    if (!NAME_RE.test(name) || FORBIDDEN_NAMES.has(name)) return null;
    return { section: parts[1], name, provider };
  }
  return null;
}

/**
 * Build a slot name.
 *
 * @param section - Settings section
 * @param provider - Provider
 * @param name - Runtime or skill name (override sections only)
 * @returns The slot name
 */
export function slotName(section: ParsedSlot['section'], provider: string, name?: string): string {
  return section === 'global' ? `${K.SLOT_ROOT}.global.${provider}` : `${K.SLOT_ROOT}.${section}.${name}.${provider}`;
}

/** A change found by diffing two apiKeys sections (no counter yet). */
export interface DetectedChange {
  slot: string;
  op: 'set' | 'delete';
  value?: SecretString;
  source?: 'global' | 'custom';
}

/**
 * Compare apiKeys before and after a save, leaf by leaf. Equal values make
 * nothing; a leaf that appeared or changed is a `set`; one that disappeared
 * is a `delete`. Slots a peer could not apply (a name with a dot, an unknown
 * provider) are skipped and counted in `skipped`.
 *
 * @param before - apiKeys before the save
 * @param after - apiKeys after the save
 * @returns The changes and how many leaves were skipped
 */
export function diffApiKeys(
  before: ApiKeysSettings | undefined,
  after: ApiKeysSettings | undefined,
): { changes: DetectedChange[]; skipped: number } {
  const changes: DetectedChange[] = [];
  let skipped = 0;
  const leaves = (a?: ApiKeysSettings): Map<string, { value: string; source?: 'global' | 'custom' }> => {
    const out = new Map<string, { value: string; source?: 'global' | 'custom' }>();
    for (const [p, v] of Object.entries(a?.global ?? {})) {
      if (typeof v === 'string' && v !== '' && API_KEY_PROVIDERS.includes(p as never)) out.set(slotName('global', p), { value: v });
    }
    for (const section of ['runtimeOverrides', 'skillOverrides'] as const) {
      for (const [name, byProvider] of Object.entries(a?.[section] ?? {})) {
        for (const [p, cfg] of Object.entries(byProvider ?? {})) {
          const c = cfg as ApiKeyConfig | undefined;
          if (!c || typeof c.key !== 'string' || c.key === '') continue;
          const slot = slotName(section, p, name);
          if (!parseSlot(slot)) { skipped++; continue; }
          out.set(slot, { value: c.key, source: c.source });
        }
      }
    }
    return out;
  };
  const b = leaves(before);
  const a = leaves(after);
  for (const [slot, now] of a) {
    const was = b.get(slot);
    if (was && was.value === now.value && was.source === now.source) continue;
    changes.push({ slot, op: 'set', value: new SecretString(now.value), ...(now.source ? { source: now.source } : {}) });
  }
  for (const slot of b.keys()) if (!a.has(slot)) changes.push({ slot, op: 'delete' });
  return { changes, skipped };
}

/**
 * Validate a change from the wire before it touches Settings.
 *
 * @param change - A change decoded from a plaintext
 * @returns true when the slot name, op and value shape are acceptable
 */
export function isValidChange(change: SlotChange): boolean {
  const parsed = parseSlot(change.slot);
  if (!parsed) return false;
  if (!Number.isSafeInteger(change.counter) || change.counter < 0 || typeof change.by !== 'string' || !change.by) return false;
  if (change.op === 'delete') return true;
  if (change.op !== 'set' || !change.value) return false;
  const v = change.value.reveal();
  if (typeof v !== 'string' || v === '' || v.length > MAX_VALUE_LENGTH) return false;
  if (parsed.section !== 'global' && change.source !== 'global' && change.source !== 'custom') return false;
  return true;
}

/**
 * Apply one change to an apiKeys section without mutating the input.
 *
 * @param apiKeys - The current section (may be undefined)
 * @param change - A validated change
 * @returns The new section
 */
export function applyChangeToApiKeys(apiKeys: ApiKeysSettings | undefined, change: SlotChange): ApiKeysSettings {
  const parsed = parseSlot(change.slot);
  if (!parsed) return apiKeys ?? { global: {} };
  const next: ApiKeysSettings = {
    global: { ...(apiKeys?.global ?? {}) },
    ...(apiKeys?.runtimeOverrides ? { runtimeOverrides: structuredClone(apiKeys.runtimeOverrides) } : {}),
    ...(apiKeys?.skillOverrides ? { skillOverrides: structuredClone(apiKeys.skillOverrides) } : {}),
  };
  if (parsed.section === 'global') {
    if (change.op === 'set') next.global[parsed.provider] = change.value!.reveal();
    else delete next.global[parsed.provider];
    return next;
  }
  const section = parsed.section;
  const bucket = (next[section] ??= {});
  const entry = (bucket[parsed.name!] ??= {});
  if (change.op === 'set') entry[parsed.provider] = { key: change.value!.reveal(), source: change.source! };
  else {
    delete entry[parsed.provider];
    if (Object.keys(entry).length === 0) delete bucket[parsed.name!];
    if (Object.keys(bucket).length === 0) delete next[section];
  }
  return next;
}

/**
 * Per-slot counters and tombstones of one machine (never values).
 */
export class SlotStore {
  private readonly slots = new Map<string, SlotRecord>();

  /**
   * @param initial - Records loaded from `slots.json`
   */
  constructor(initial: Record<string, SlotRecord> = {}) {
    for (const [k, v] of Object.entries(initial)) this.slots.set(k, { ...v });
  }

  /** @returns A plain object for `slots.json` */
  toJSON(): Record<string, SlotRecord> {
    return Object.fromEntries(this.slots);
  }

  /** @returns Number of slots known (including tombstones) */
  get size(): number {
    return this.slots.size;
  }

  /** @returns The highest counter seen on this account */
  maxCounter(): number {
    let m = 0;
    for (const r of this.slots.values()) m = Math.max(m, r.counter);
    return m;
  }

  /**
   * Counter for a new local change: one above every counter seen.
   *
   * @returns The next counter
   */
  nextCounter(): number {
    return this.maxCounter() + 1;
  }

  /**
   * @param slot - Slot name
   * @returns The stored record, if any
   */
  get(slot: string): SlotRecord | undefined {
    return this.slots.get(slot);
  }

  /**
   * Would an incoming op win? It must be greater by (counter, by).
   *
   * @param slot - Slot name
   * @param counter - Incoming counter
   * @param by - Incoming sender machine id
   * @returns true when it should apply
   */
  wins(slot: string, counter: number, by: string): boolean {
    const cur = this.slots.get(slot);
    if (!cur) return true;
    if (counter !== cur.counter) return counter > cur.counter;
    return by > cur.by;
  }

  /**
   * Record an applied (or locally made) change.
   *
   * @param change - The change that now stands for its slot
   */
  record(change: Pick<SlotChange, 'slot' | 'op' | 'counter' | 'by'>): void {
    this.slots.set(change.slot, { counter: change.counter, by: change.by, ...(change.op === 'delete' ? { deleted: true } : {}) });
  }

  /**
   * Keep only the changes that win, recording them. Losers are dropped.
   *
   * @param changes - Incoming changes, in any order
   * @returns The accepted changes and how many lost
   */
  accept(changes: SlotChange[]): { accepted: SlotChange[]; dropped: number } {
    const accepted: SlotChange[] = [];
    let dropped = 0;
    for (const c of changes) {
      if (this.wins(c.slot, c.counter, c.by)) { this.record(c); accepted.push(c); } else dropped++;
    }
    return { accepted, dropped };
  }
}
