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

/** The registry read, with the reason when it could not be read. */
export interface PluginRegistryResult {
	items: PluginRegistryItem[];
	/** Null when the registry was read; otherwise why it was not (never an empty list that looks normal). */
	error: string | null;
}

/**
 * Downloads the plugin registry and says whether that worked.
 *
 * @param fetchFn - fetch implementation (injected for tests)
 * @returns The listed plugins and an error message when the registry is unreachable or malformed
 */
export async function fetchPluginRegistryResult(
	fetchFn: typeof fetch = fetch,
): Promise<PluginRegistryResult> {
	try {
		const res = await fetchFn(MARKETPLACE_CONSTANTS.PUBLIC_PLUGIN_REGISTRY_URL, {
			signal: AbortSignal.timeout(MARKETPLACE_CONSTANTS.REGISTRY_FETCH_TIMEOUT),
		});
		if (!res.ok) return { items: [], error: `The plugin list could not be loaded (${res.status}).` };
		const data = (await res.json()) as { items?: unknown };
		if (!data || !Array.isArray(data.items)) return { items: [], error: 'The plugin list is not in the expected format.' };
		return {
			items: data.items.filter(
				(i): i is PluginRegistryItem =>
					typeof i === 'object' && i !== null && (i as { type?: unknown }).type === 'plugin',
			),
			error: null,
		};
	} catch (error) {
		return { items: [], error: `The plugin list could not be loaded (${error instanceof Error ? error.message : String(error)}).` };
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
	return (await fetchPluginRegistryResult(fetchFn)).items;
}
