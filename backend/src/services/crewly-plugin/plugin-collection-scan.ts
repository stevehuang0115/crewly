/**
 * Static scan of a plugin sidecar's files for app-data collections (spec 2.3).
 *
 * An install is rejected when the bundle touches a collection that
 * `permissions.ui.appData` does not declare. Anything the scan cannot read
 * with certainty (a computed collection name, `crewly.db` stored in a
 * variable, a null-collection subscription) counts as unknown and is refused.
 */

import path from 'path';
import { CREWLY_PLUGIN_CONSTANTS } from '../../constants.js';
import type { PluginManifest } from './plugin-manifest.types.js';

/** Outcome of a collection scan. */
export interface CollectionScanResult {
  /** True when the sidecar touches only declared collections and nothing was unreadable. */
  ok: boolean;
  /** Number of sidecar files whose text was scanned. */
  examined: number;
  /** Literal collection names found, sorted. */
  collections: string[];
  /** One human-readable problem per finding. */
  problems: string[];
}

/** Every standalone use of the identifier `crewly` (not `crewly-video`, `/crewly/`, `crewlyX`, `@crewly`). */
const CREWLY_IDENT = /(?<![\w$\-/@])crewly(?![\w$\-])/g;
/** The only forms the scan understands. Anything else after `crewly` is "cannot tell". */
const DB_METHOD_CALL = /^\s*\.\s*db\s*\.\s*([A-Za-z_$][\w$]*)\s*\(\s*/;
const OTHER_PROPERTY = /^\s*\.\s*(?!db(?![\w$]))[A-Za-z_$][\w$]*/;
const LITERAL_ARG = /^(['"`])([^'"`$\\\n]*)\1\s*[,)]/;

/**
 * Scans the sidecar files of a plugin download for app-data collection names.
 *
 * @param entries - Every downloaded file, keyed by plugin-relative path
 * @param manifest - The validated plugin manifest (needs `ui`)
 * @returns The scan result; `ok` is false when there is nothing to scan
 */
export function scanSidecarCollections(entries: Map<string, Buffer>, manifest: PluginManifest): CollectionScanResult {
  const result: CollectionScanResult = { ok: false, examined: 0, collections: [], problems: [] };
  const ui = manifest.ui;
  if (!ui) {
    result.problems.push('the plugin declares no ui');
    return result;
  }
  const root = path.posix.dirname(ui.entry);
  if (root === '.' || root === '') {
    result.problems.push(`ui.entry ${ui.entry} must be inside a folder (for example ui/index.html)`);
    return result;
  }
  if (!entries.has(ui.entry)) {
    result.problems.push(`ui.entry ${ui.entry} is not part of the plugin files`);
    return result;
  }
  const declared = new Set(manifest.permissions?.ui?.appData ?? []);
  const found = new Set<string>();

  for (const [rel, data] of entries) {
    if (!rel.startsWith(`${root}/`)) continue;
    if (!CREWLY_PLUGIN_CONSTANTS.SIDECAR.SCAN_EXTENSIONS.includes(path.posix.extname(rel).toLowerCase() as never)) continue;
    result.examined += 1;
    // Comments are NOT stripped: without a tokenizer, text that looks like a comment may be code (a string such as "//cdn", a regex).
    // So a commented-out use of `crewly` is refused too; remove it or reword it.
    const text = data.toString('utf8');

    // Inverse rule: every use of `crewly` must be a known-safe form, else it cannot be checked.
    for (const m of text.matchAll(CREWLY_IDENT)) {
      const rest = text.slice((m.index ?? 0) + m[0].length);
      const call = DB_METHOD_CALL.exec(rest);
      if (call) {
        const arg = LITERAL_ARG.exec(rest.slice(call[0].length));
        if (!arg) {
          result.problems.push(`${rel}: crewly.db.${call[1]}() is called with a collection name that is not a plain string, so it cannot be checked`);
          continue;
        }
        const name = arg[2];
        if (!CREWLY_PLUGIN_CONSTANTS.SIDECAR.COLLECTION_NAME_PATTERN.test(name)) {
          result.problems.push(`${rel}: "${name}" is not a valid collection name`);
          continue;
        }
        found.add(name);
        if (!declared.has(name)) {
          result.problems.push(`${rel}: collection "${name}" is not declared in permissions.ui.appData`);
        }
      } else if (!OTHER_PROPERTY.test(rest)) {
        const line = text.slice(0, m.index ?? 0).split('\n').length;
        result.problems.push(`${rel}:${line}: \`crewly\` is used in a way the scan cannot follow (alias, optional chaining, indexing, destructuring or no direct crewly.db call), so it cannot be checked (comments are not skipped: remove or reword a commented-out use)`);
      }
    }
  }

  result.collections = [...found].sort();
  if (result.examined === 0) {
    result.problems.push(`no scannable files under ${root}/ (looked for ${CREWLY_PLUGIN_CONSTANTS.SIDECAR.SCAN_EXTENSIONS.join(', ')})`);
  }
  result.ok = result.problems.length === 0;
  return result;
}

/**
 * Formats a failed scan as one install error message.
 *
 * @param pluginId - Plugin id
 * @param scan - A scan result with `ok === false`
 * @returns The message shown to the user
 */
export function describeScanFailure(pluginId: string, scan: CollectionScanResult): string {
  return `plugin ${pluginId}: sidecar rejected (${scan.examined} file(s) scanned): ${scan.problems.join('; ')}`;
}
