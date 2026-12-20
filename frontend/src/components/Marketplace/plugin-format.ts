/**
 * Plain-words helpers for the Crewly Plugin pages: what a plugin can do, what
 * it needs, and how its skills are described.
 *
 * @module components/Marketplace/plugin-format
 */

import type { PluginDetail, PluginPermissionsView } from '../../services/crewly-plugin.service';

/** One line of "what it can do". */
export interface PermissionRow {
  /** Stable key for the row */
  key: string;
  /** The sentence shown to the person */
  text: string;
  /** Extra line under it (credits, sign-in) */
  note?: string;
  /** True for the row that spends money (shown highlighted) */
  spendsMoney?: boolean;
}

/**
 * Turn a plugin's permissions into plain sentences. Money is always listed, and always last but one,
 * so a person cannot miss it.
 *
 * @param permissions - The manifest permissions (may be absent)
 * @param spendsMoneyNote - What the plugin spends, in the plugin's words when known
 * @returns Rows to render, in a stable order
 */
export function describePermissions(
  permissions: PluginPermissionsView | undefined,
  spendsMoneyNote = 'It uses credits on a paid account. You can set a limit after installing.',
): PermissionRow[] {
  const rows: PermissionRow[] = [];
  if (!permissions) return rows;
  for (const host of permissions.network ?? []) {
    rows.push({ key: `network:${host}`, text: `Open ${host}` });
  }
  for (const path of permissions.filesystem?.read ?? []) {
    rows.push({ key: `read:${path}`, text: `Read files in ${path}` });
  }
  for (const path of permissions.filesystem?.write ?? []) {
    rows.push({ key: `write:${path}`, text: `Write files in ${path}` });
  }
  for (const name of permissions.secrets ?? []) {
    rows.push({ key: `secret:${name}`, text: `Use the saved secret ${name}` });
  }
  for (const name of permissions.system ?? []) {
    rows.push({ key: `system:${name}`, text: `Use the program ${name}` });
  }
  if (permissions.spendsMoney === true) {
    rows.push({ key: 'money', text: 'Spend money', note: spendsMoneyNote, spendsMoney: true });
  }
  if (permissions.ui) {
    rows.push({ key: 'ui', text: 'Show a page on Crewly Cloud', note: 'Needs you to be signed in to Crewly Cloud' });
  }
  return rows;
}

/**
 * The lines under "What it needs".
 *
 * @param detail - Plugin detail
 * @returns Sentences, empty when the plugin needs nothing extra
 */
export function describeRequirements(detail: Pick<PluginDetail, 'requiresSkills' | 'requiresTools'>): string[] {
  const lines: string[] = [];
  if (detail.requiresSkills.length > 0) lines.push(`Skills: ${detail.requiresSkills.join(', ')}.`);
  if (detail.requiresTools.length > 0) {
    lines.push(`Programs on your machine: ${detail.requiresTools.map((t) => t.name).join(', ')}.`);
  }
  return lines;
}

/**
 * Join names for a sentence: "a", "a and b", "a, b and c".
 *
 * @param names - Names to join
 * @returns A readable list
 */
export function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * Turn a skill id such as "flow-generate-video" into "Flow generate video".
 * The manifest has no friendly label field for skills yet, so this is the fallback.
 *
 * @param id - Skill id
 * @returns Sentence-case label
 */
export function humanizeId(id: string): string {
  const text = id.replace(/[-_]+/g, ' ').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : id;
}

/**
 * What to print as the price: plugins are free (D-478), so official and "free" licences read "Free".
 *
 * @param detail - Plugin detail
 * @returns Licence label
 */
export function licenseLabel(detail: { license: string; official?: boolean }): string {
  return detail.official || detail.license === 'free' ? 'Free' : detail.license;
}
