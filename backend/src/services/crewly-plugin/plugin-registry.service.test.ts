import { fetchPluginRegistry } from './plugin-registry.service.js';
import { MARKETPLACE_CONSTANTS } from '../../../../config/constants.js';

const reply = (body: unknown, ok = true): typeof fetch =>
	jest.fn(async () => ({ ok, json: async () => body })) as unknown as typeof fetch;

describe('fetchPluginRegistry', () => {
	it('reads the plugin registry URL and returns plugin items', async () => {
		const f = reply({ items: [{ id: 'video-studio', type: 'plugin', version: '1.0.0' }, { id: 'x', type: 'skill' }] });
		const items = await fetchPluginRegistry(f);
		expect(items.map((i) => i.id)).toEqual(['video-studio']);
		expect((f as unknown as jest.Mock).mock.calls[0][0]).toBe(MARKETPLACE_CONSTANTS.PUBLIC_PLUGIN_REGISTRY_URL);
	});

	it('returns an empty list on a bad status, malformed body or network error', async () => {
		expect(await fetchPluginRegistry(reply({}, false))).toEqual([]);
		expect(await fetchPluginRegistry(reply({ items: 'no' }))).toEqual([]);
		const boom = jest.fn(async () => {
			throw new Error('offline');
		}) as unknown as typeof fetch;
		expect(await fetchPluginRegistry(boom)).toEqual([]);
	});
});

describe('fetchPluginRegistryResult', () => {
	it('reports why the registry could not be read instead of an empty list', async () => {
		const { fetchPluginRegistryResult } = await import('./plugin-registry.service.js');
		const down = await fetchPluginRegistryResult((async () => ({ ok: false, status: 503 })) as unknown as typeof fetch);
		expect(down.items).toEqual([]);
		expect(down.error).toContain('503');
		const thrown = await fetchPluginRegistryResult((async () => { throw new Error('offline'); }) as unknown as typeof fetch);
		expect(thrown.error).toContain('offline');
		const bad = await fetchPluginRegistryResult((async () => ({ ok: true, json: async () => ({}) })) as unknown as typeof fetch);
		expect(bad.error).not.toBeNull();
		const good = await fetchPluginRegistryResult((async () => ({ ok: true, json: async () => ({ items: [{ type: 'plugin', id: 'a' }, { type: 'skill' }] }) })) as unknown as typeof fetch);
		expect(good.error).toBeNull();
		expect(good.items).toHaveLength(1);
	});
});
