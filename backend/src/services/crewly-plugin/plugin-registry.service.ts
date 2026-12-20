/**
 * Fetches the public plugin registry (specs/2026-12-19-crewly-plugin.md, 4.1, 4.2).
 *
 * Plugins live in their own file, never in the skills registry old clients
 * read, so plugin auto-update has to read this one separately.
 *
 * @module services/crewly-plugin/plugin-registry
 */

import { MARKETPLACE_CONSTANTS } from '../../../../config/constants.js';
import type { PluginRegistryItem } from './plugin-manifest.types.js';

/** The registry items plus whether the registry could be read at all. */
export interface PluginRegistryStatus {
	items: PluginRegistryItem[];
	/** False when the registry was unreachable or malformed (an empty list is then not "no plugins"). */
	reachable: boolean;
}

/**
 * Downloads the plugin registry and says whether it could be read.
 *
 * @param fetchFn - fetch implementation (injected for tests)
 * @returns The listed plugins and a reachability flag
 */
export async function fetchPluginRegistryStatus(
	fetchFn: typeof fetch = fetch,
): Promise<PluginRegistryStatus> {
	try {
		const res = await fetchFn(MARKETPLACE_CONSTANTS.PUBLIC_PLUGIN_REGISTRY_URL, {
			signal: AbortSignal.timeout(MARKETPLACE_CONSTANTS.REGISTRY_FETCH_TIMEOUT),
		});
		if (!res.ok) return { items: [], reachable: false };
		const data = (await res.json()) as { items?: unknown };
		if (!data || !Array.isArray(data.items)) return { items: [], reachable: false };
		return {
			reachable: true,
			items: data.items.filter(
				(i): i is PluginRegistryItem =>
					typeof i === 'object' && i !== null && (i as { type?: unknown }).type === 'plugin',
			),
		};
	} catch {
		return { items: [], reachable: false };
	}
}

/**
 * Downloads the plugin registry and returns its items.
 *
 * @param fetchFn - fetch implementation (injected for tests)
 * @returns The listed plugins; an empty list when the registry is unreachable or malformed
 */
export async function fetchPluginRegistry(
	fetchFn: typeof fetch = fetch,
): Promise<PluginRegistryItem[]> {
	return (await fetchPluginRegistryStatus(fetchFn)).items;
}
