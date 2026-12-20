/**
 * Local key material and state of key sync, under
 * `~/.crewly/keysync/<accountId>/` (directory 0700, files 0600).
 *
 * Same trust boundary as `cloud/config.json`: anyone who can read the user's
 * home directory can read it. Private keys never leave this module's files,
 * are never logged and are not part of backups (see the exclusions in the
 * backup and team-export code).
 *
 * @module services/keysync/keysync-keystore
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { KEYSYNC_CONSTANTS as K } from '../../constants.js';
import { atomicWriteJson } from '../../utils/file-io.utils.js';
import { generateMachineKeys, type MachineKeyMaterial } from './keysync-crypto.js';
import type { Pin, SlotRecord } from './keysync.types.js';

const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** Counters of envelopes, persisted before sending. */
export interface SyncState {
  /** Last `seq` used per recipient machine. */
  sendSeq: Record<string, number>;
  /** Highest `seq` accepted per sender machine. */
  recvSeq: Record<string, number>;
  /** Machine id of this machine in the circle. */
  machineId?: string;
  /** Cursor of the last envelope fetched. */
  cursor?: string;
}

/** A local value that a join overwrote, kept for a few days. */
export interface ReplacedEntry {
  slot: string;
  /** The old local value; the file is 0600 like settings.json. */
  value: string;
  source?: 'global' | 'custom';
  replacedAt: string;
}

/** What {@link KeysyncKeyStore.verifyAndRepairModes} found. */
export interface ModeCheck {
  /** Paths examined (a check over nothing is not a pass). */
  examined: number;
  /** Paths whose mode was wider than allowed and has been repaired. */
  repaired: string[];
}

/**
 * Store for one account's key material on this machine.
 */
export class KeysyncKeyStore {
  readonly dir: string;

  /**
   * @param crewlyHome - The Crewly home (`~/.crewly`)
   * @param accountId - Account id; must be a plain identifier (it becomes a directory name)
   * @throws When the account id could escape the directory
   */
  constructor(crewlyHome: string, accountId: string) {
    if (!ACCOUNT_ID_RE.test(accountId)) throw new Error('keysync: invalid account id');
    this.dir = path.join(crewlyHome, K.DIR_NAME, accountId);
  }

  private file(name: string): string {
    return path.join(this.dir, name);
  }

  /** Create the directory (0700) and fix its mode. */
  async ensureDir(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: K.DIR_MODE });
    await fs.chmod(path.dirname(this.dir), K.DIR_MODE);
    await fs.chmod(this.dir, K.DIR_MODE);
  }

  private async readJson<T>(name: string): Promise<T | null> {
    try {
      return JSON.parse(await fs.readFile(this.file(name), 'utf8')) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  private async writeJson(name: string, data: unknown): Promise<void> {
    await this.ensureDir();
    await atomicWriteJson(this.file(name), data, { mode: K.FILE_MODE });
  }

  /** @returns The machine's keys, or null when sync was never turned on here */
  async loadKeys(): Promise<MachineKeyMaterial | null> {
    return this.readJson<MachineKeyMaterial>(K.FILES.MACHINE_KEYS);
  }

  /**
   * Load the keys, creating them on first use.
   *
   * @returns The keys and whether they were just created
   */
  async loadOrCreateKeys(): Promise<{ keys: MachineKeyMaterial; created: boolean }> {
    const existing = await this.loadKeys();
    if (existing) return { keys: existing, created: false };
    const keys = generateMachineKeys();
    await this.writeJson(K.FILES.MACHINE_KEYS, keys);
    return { keys, created: true };
  }

  /** @returns The pin, or null */
  async loadPin(): Promise<Pin | null> {
    return this.readJson<Pin>(K.FILES.PIN);
  }

  /** @param pin - The pin to persist */
  async savePin(pin: Pin): Promise<void> {
    await this.writeJson(K.FILES.PIN, pin);
  }

  /** @returns Slot counters (no values) */
  async loadSlots(): Promise<Record<string, SlotRecord>> {
    return (await this.readJson<Record<string, SlotRecord>>(K.FILES.SLOTS)) ?? {};
  }

  /** @param slots - Slot counters to persist */
  async saveSlots(slots: Record<string, SlotRecord>): Promise<void> {
    await this.writeJson(K.FILES.SLOTS, slots);
  }

  /** @returns Envelope counters */
  async loadState(): Promise<SyncState> {
    return (await this.readJson<SyncState>(K.FILES.STATE)) ?? { sendSeq: {}, recvSeq: {} };
  }

  /** @param state - Envelope counters to persist */
  async saveState(state: SyncState): Promise<void> {
    await this.writeJson(K.FILES.STATE, state);
  }

  /**
   * Take the next envelope counter for a recipient and persist it before it
   * is used, so a crash can skip a number but never repeat one.
   *
   * @param recipientMachineId - The recipient
   * @returns The new, strictly larger counter
   */
  async nextSendSeq(recipientMachineId: string): Promise<number> {
    const state = await this.loadState();
    const seq = (state.sendSeq[recipientMachineId] ?? 0) + 1;
    state.sendSeq[recipientMachineId] = seq;
    await this.saveState(state);
    return seq;
  }

  /**
   * Local values that a join overwrote, minus those past retention (which
   * are removed from the file).
   *
   * @param now - Current time (ms)
   * @returns The entries still kept
   */
  async loadReplaced(now = Date.now()): Promise<ReplacedEntry[]> {
    const all = (await this.readJson<ReplacedEntry[]>(K.FILES.REPLACED)) ?? [];
    const keep = all.filter((e) => now - Date.parse(e.replacedAt) < K.REPLACED_RETENTION_MS);
    if (keep.length !== all.length) await this.writeJson(K.FILES.REPLACED, keep);
    return keep;
  }

  /**
   * Remember values a join is about to overwrite.
   *
   * @param entries - The old local values
   * @param now - Current time (ms)
   */
  async addReplaced(entries: ReplacedEntry[], now = Date.now()): Promise<void> {
    if (entries.length === 0) return;
    const kept = await this.loadReplaced(now);
    await this.writeJson(K.FILES.REPLACED, [...kept, ...entries]);
  }

  /**
   * Forget replaced entries (after they were restored).
   *
   * @param keep - Predicate: true for entries to keep
   * @param now - Current time (ms)
   */
  async filterReplaced(keep: (e: ReplacedEntry) => boolean, now = Date.now()): Promise<void> {
    const kept = (await this.loadReplaced(now)).filter(keep);
    await this.writeJson(K.FILES.REPLACED, kept);
  }

  /**
   * Check the directory and every file for a mode wider than 0700 / 0600 and
   * repair it. Sync must not run on a key file other users can read.
   *
   * @returns How many paths were examined and which were repaired
   */
  async verifyAndRepairModes(): Promise<ModeCheck> {
    const result: ModeCheck = { examined: 0, repaired: [] };
    const check = async (p: string, allowed: number): Promise<void> => {
      let st;
      try {
        st = await fs.stat(p);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw err;
      }
      result.examined++;
      if ((st.mode & 0o777 & ~allowed) !== 0) {
        await fs.chmod(p, allowed);
        result.repaired.push(path.relative(this.dir, p) || '.');
      }
    };
    await check(this.dir, K.DIR_MODE);
    for (const name of Object.values(K.FILES)) await check(this.file(name), K.FILE_MODE);
    return result;
  }

  /** Delete everything this machine holds for the account ("turn off sync"). */
  async destroy(): Promise<void> {
    await fs.rm(this.dir, { recursive: true, force: true });
  }
}
