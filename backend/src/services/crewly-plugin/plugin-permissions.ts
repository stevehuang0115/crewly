/**
 * Permission comparison for plugin updates (spec 6.2): an update that asks
 * for more than the installed version is a new install the owner accepts again.
 */

import type { PluginPermissions } from './plugin-manifest.types.js';

/** Returns true when every item of `next` is already in `old`. */
function isSubset(old: readonly string[] | undefined, next: readonly string[] | undefined): boolean {
  const have = new Set(old ?? []);
  return (next ?? []).every((v) => have.has(v));
}

/**
 * Lists what a new permission set asks for beyond the old one.
 *
 * @param old - Permissions of the installed version (undefined = none)
 * @param next - Permissions of the new version (undefined = none)
 * @returns Names of the permission fields that grew; empty when same or smaller
 */
export function permissionGrowth(old: PluginPermissions | undefined, next: PluginPermissions | undefined): string[] {
  const grown: string[] = [];
  const check = (name: string, a?: readonly string[], b?: readonly string[]): void => {
    if (!isSubset(a, b)) grown.push(name);
  };
  check('agentRoles', old?.agentRoles, next?.agentRoles);
  check('browser.sites', old?.browser?.sites, next?.browser?.sites);
  check('network', old?.network, next?.network);
  check('filesystem.read', old?.filesystem?.read, next?.filesystem?.read);
  check('filesystem.write', old?.filesystem?.write, next?.filesystem?.write);
  check('secrets', old?.secrets, next?.secrets);
  check('system', old?.system, next?.system);
  check('ui.appData', old?.ui?.appData, next?.ui?.appData);
  if (!old?.spendsMoney && next?.spendsMoney) grown.push('spendsMoney');
  if (!old?.ui?.comments && next?.ui?.comments) grown.push('ui.comments');
  return grown;
}
