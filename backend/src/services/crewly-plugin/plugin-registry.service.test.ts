import { fetchPluginRegistry, fetchPluginRegistryStatus } from './plugin-registry.service.js';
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

describe('fetchPluginRegistryStatus', () => {
	it('tells an empty registry from an unreachable one', async () => {
		expect(await fetchPluginRegistryStatus(reply({ items: [] }))).toEqual({ items: [], reachable: true });
		expect((await fetchPluginRegistryStatus(reply({}, false))).reachable).toBe(false);
		expect((await fetchPluginRegistryStatus(reply({ items: 'no' }))).reachable).toBe(false);
		const boom = jest.fn(async () => {
			throw new Error('offline');
		}) as unknown as typeof fetch;
		expect((await fetchPluginRegistryStatus(boom)).reachable).toBe(false);
	});
});
