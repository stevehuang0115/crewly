/**
 * The IDE's preferences (`/api/cloud/ui-prefs`) on this computer: one JSON
 * document in CREWLY_HOME, with the Cloud's rules — the writer sends the
 * version it read, and a stale version gets the current document back (409).
 *
 * @module services/ide-local/ui-prefs.store
 */

import * as path from 'path';
import { IDE_LOCAL_CONSTANTS } from '../../constants.js';
import { atomicWriteJson, ensureDir, safeReadJson, withOperationLock } from '../../utils/file-io.utils.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';

/** What the API returns. */
export interface UiPrefsView {
  prefs: Record<string, unknown>;
  /** 0 = nothing stored yet */
  version: number;
  updatedAt: string | null;
}

/** A failure with the Cloud's status and code. */
export class UiPrefsError extends Error {
  /**
   * @param status - HTTP status
   * @param code - Stable code
   * @param message - Human text
   * @param current - The current document, on a version conflict
   */
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly current?: UiPrefsView,
  ) {
    super(message);
  }
}

/**
 * Check a preferences object.
 *
 * @param prefs - Value from the request body
 * @returns The object
 * @throws UiPrefsError 400 (not an object, bad key) or 413 (too large)
 */
export function validateUiPrefs(prefs: unknown): Record<string, unknown> {
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) {
    throw new UiPrefsError(400, 'invalid_prefs', 'prefs must be a JSON object');
  }
  for (const key of Object.keys(prefs)) {
    if (!IDE_LOCAL_CONSTANTS.UI_PREFS_KEY_PATTERN.test(key)) {
      throw new UiPrefsError(400, 'invalid_key', `Key not allowed: ${key.slice(0, 80)}`);
    }
  }
  if (Buffer.byteLength(JSON.stringify(prefs), 'utf8') > IDE_LOCAL_CONSTANTS.UI_PREFS_MAX_BYTES) {
    throw new UiPrefsError(413, 'payload_too_large', `prefs larger than ${IDE_LOCAL_CONSTANTS.UI_PREFS_MAX_BYTES} bytes`);
  }
  return prefs as Record<string, unknown>;
}

const EMPTY: UiPrefsView = { prefs: {}, version: 0, updatedAt: null };

/** The preferences file. */
export class UiPrefsStore {
  private readonly file: string;

  /**
   * @param home - CREWLY_HOME
   * @param now - Clock
   */
  constructor(
    home: string = getCrewlyHomePath(),
    private readonly now: () => Date = () => new Date(),
  ) {
    this.file = path.join(home, IDE_LOCAL_CONSTANTS.HOME_DIR, IDE_LOCAL_CONSTANTS.UI_PREFS_FILE);
  }

  /**
   * Read the document.
   *
   * @returns The document, or an empty one at version 0
   */
  async get(): Promise<UiPrefsView> {
    const raw = await safeReadJson<Partial<UiPrefsView> | null>(this.file, null);
    if (!raw || typeof raw !== 'object') return { ...EMPTY };
    const prefs = raw.prefs && typeof raw.prefs === 'object' && !Array.isArray(raw.prefs) ? raw.prefs : {};
    const version = typeof raw.version === 'number' && Number.isInteger(raw.version) && raw.version >= 0 ? raw.version : 0;
    return { prefs, version, updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null };
  }

  /**
   * Replace the document if `baseVersion` is still the stored version.
   *
   * @param prefs - New preferences object
   * @param baseVersion - Version the caller read (0 = nothing stored yet)
   * @returns The stored document, version bumped by one
   * @throws UiPrefsError 400 / 413 on a bad document, 409 (with the current document) on a stale version
   */
  async put(prefs: unknown, baseVersion: unknown): Promise<UiPrefsView> {
    if (typeof baseVersion !== 'number' || !Number.isInteger(baseVersion) || baseVersion < 0) {
      throw new UiPrefsError(400, 'invalid_request', 'baseVersion (non-negative integer) is required');
    }
    const valid = validateUiPrefs(prefs);
    return withOperationLock(`ide-ui-prefs:${this.file}`, async () => {
      const current = await this.get();
      if (current.version !== baseVersion) {
        throw new UiPrefsError(409, 'version_conflict', 'The preferences changed on another device', current);
      }
      const next: UiPrefsView = { prefs: valid, version: baseVersion + 1, updatedAt: this.now().toISOString() };
      await ensureDir(path.dirname(this.file));
      await atomicWriteJson(this.file, next);
      return next;
    });
  }
}
