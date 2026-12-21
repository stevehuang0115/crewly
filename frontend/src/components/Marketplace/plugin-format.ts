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

/** Permission fields the rows below know how to word. Anything else gets a generic row. */
const KNOWN_PERMISSION_KEYS = ['agentRoles', 'browser', 'network', 'filesystem', 'secrets', 'spendsMoney', 'system', 'ui'] as const;

/**
 * The host of a site pattern such as "https://flow.google.com/*".
 *
 * @param site - Site pattern from the manifest
 * @returns Host name, or the pattern itself when it has no scheme
 */
export function siteHost(site: string): string {
  return site.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/[/?#].*$/, '') || site;
}

/**
 * Say a file pattern in plain words: "$PROJECT/video/**" becomes "your project's video folder".
 *
 * @param pattern - Path pattern from the manifest
 * @returns Readable place
 */
export function describePath(pattern: string): string {
  const cleaned = pattern.replace(/\/?\*+$/, '');
  if (cleaned === '$PROJECT' || cleaned === '') return 'your project';
  if (cleaned.startsWith('$PROJECT/')) return `your project's ${cleaned.slice('$PROJECT/'.length)} folder`;
  return cleaned;
}

/** Role words that read better in capitals. */
const ROLE_ACRONYMS: Record<string, string> = { qa: 'QA', pm: 'PM', ux: 'UX' };

/**
 * One agent-role permission in words. "*" means every role; role ids like "team-leader" are
 * shown as plain words with no plural ("whose role is team leader"), and short ones like "qa" in capitals.
 *
 * @param role - Role id from the manifest
 * @returns The sentence
 */
export function describeRole(role: string): string {
  if (role.trim() === '*') return 'Work with anyone on your team';
  const words = role
    .trim()
    .replace(/[-_]+/g, ' ')
    .split(' ')
    .map((w) => (ROLE_ACRONYMS[w.toLowerCase()] ?? w))
    .join(' ');
  return `Work with team members whose role is ${words}`;
}

/**
 * Turn a plugin's permissions into plain sentences. Money is always listed, and always last but one,
 * so a person cannot miss it. Every permission the manifest can carry produces a row: a key this
 * code does not know gets a generic row, never nothing.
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
  for (const role of permissions.agentRoles ?? []) {
    rows.push({ key: `role:${role}`, text: describeRole(role) });
  }
  for (const site of permissions.browser?.sites ?? []) {
    rows.push({ key: `browser:${site}`, text: `Open ${siteHost(site)} in your browser` });
  }
  for (const host of permissions.network ?? []) {
    rows.push({ key: `network:${host}`, text: `Connect to ${host}` });
  }
  const reads = permissions.filesystem?.read ?? [];
  const writes = permissions.filesystem?.write ?? [];
  for (const path of reads.filter((r) => writes.includes(r))) {
    rows.push({ key: `readwrite:${path}`, text: `Read and write files in ${describePath(path)}` });
  }
  for (const path of reads.filter((r) => !writes.includes(r))) {
    rows.push({ key: `read:${path}`, text: `Read files in ${describePath(path)}` });
  }
  for (const path of writes.filter((w) => !reads.includes(w))) {
    rows.push({ key: `write:${path}`, text: `Write files in ${describePath(path)}` });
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
    const saves = (permissions.ui.appData ?? []).length > 0;
    const comments = permissions.ui.comments === true;
    rows.push({
      key: 'ui',
      text: 'Show a page on Crewly Cloud',
      note: `Needs you to be signed in to Crewly Cloud${saves ? '. It keeps its own information there' : ''}${comments ? '. People can comment on it' : ''}`,
    });
  }
  const known: readonly string[] = KNOWN_PERMISSION_KEYS;
  for (const key of Object.keys(permissions)) {
    if (!known.includes(key)) rows.push({ key: `other:${key}`, text: `Extra access this version of Crewly cannot describe (${key})` });
  }
  return rows;
}

/**
 * Say what a grown permission field means, for the update notice and dialog.
 *
 * @param field - Field name from the server, such as "browser.sites"
 * @returns A plain sentence fragment
 */
export function describeAddedPermission(field: string): string {
  const words: Record<string, string> = {
    agentRoles: 'work with more of your team members',
    'browser.sites': 'open more sites in your browser',
    network: 'connect to more websites',
    'filesystem.read': 'read more of your files',
    'filesystem.write': 'write more files',
    secrets: 'use more saved secrets',
    system: 'use more programs on your machine',
    'ui.appData': 'keep more information on its page',
    'ui.comments': 'let people comment on its page',
    spendsMoney: 'spend money',
  };
  return words[field] ?? `more access (${field})`;
}

/**
 * The lines under "What it needs": other skills, and programs with whether they were found.
 *
 * @param detail - Plugin detail
 * @returns Sentences, empty when the plugin needs nothing extra
 */
export function describeRequirements(detail: Pick<PluginDetail, 'requiresSkills' | 'requiresTools'>): string[] {
  const lines: string[] = [];
  for (const skill of detail.requiresSkills) lines.push(skill.name);
  for (const tool of detail.requiresTools) {
    const state = tool.status === 'ok' ? 'you already have it' : tool.status === 'missing' ? 'not found on this machine' : 'not checked';
    lines.push(`${tool.name}: ${state}`);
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
