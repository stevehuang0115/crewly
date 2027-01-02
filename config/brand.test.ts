/**
 * @module config/brand.test
 */

import { formerNameNote, BRAND_ADDRESSES, brandUrl, BRANDS, BRAND_ENV, DEFAULT_BRAND, activeBrand, brand, brandText, commandText, productName } from './brand';

describe('brand', () => {
	it('is the first name until the switch', () => {
		expect(DEFAULT_BRAND).toBe('crewly');
		expect(activeBrand({})).toBe('crewly');
		expect(productName('crewly')).toBe('Crewly');
	});

	it('reads another brand from the environment, and ignores a name it does not know', () => {
		expect(activeBrand({ CREWLY_BRAND: 'forone' })).toBe('forone');
		expect(activeBrand({ CREWLY_BRAND: ' ForOne ' })).toBe('forone');
		expect(activeBrand({ CREWLY_BRAND: 'something' })).toBe('crewly');
		expect(activeBrand({ CREWLY_BRAND: 'toString' })).toBe('crewly');
	});

	it('leaves every string alone under the first name', () => {
		const s = '*Steve* (from Crewly): see Crewly Cloud';
		expect(brandText(s, 'crewly')).toBe(s);
	});

	it('renames the product and its parts', () => {
		expect(brandText('*Steve* (from Crewly): hi', 'forone')).toBe('*Steve* (from ForOne OS): hi');
		expect(brandText('Not logged in to Crewly Cloud', 'forone')).toBe('Not logged in to ForOne Cloud');
		expect(brandText('Login to CrewlyAI Cloud', 'forone')).toBe('Login to ForOne Cloud');
		expect(brandText('Crewly Pro and Crewly', 'forone')).toBe('ForOne Pro and ForOne OS');
		for (const to of Object.values(BRANDS.forone.parts)) expect(to).not.toContain('Crewly');
	});

	it('never touches commands, folders or addresses', () => {
		const s = 'Run `crewly start`; files live in ~/.crewly; see crewlyai.com and CREWLY_HOME';
		expect(brandText(s, 'forone')).toBe(s);
	});

	it('renames only the written parts of a template, never what is put in', () => {
		const team = 'Crewly Product Team';
		const before = process.env[BRAND_ENV];
		try {
			delete process.env[BRAND_ENV];
			expect(brand`Crewly could not reach ${team} (${3} tries)`).toBe('Crewly could not reach Crewly Product Team (3 tries)');
			process.env[BRAND_ENV] = 'forone';
			expect(brand`Crewly could not reach ${team} (${3} tries)`).toBe('ForOne OS could not reach Crewly Product Team (3 tries)');
			expect(brand`Sign in to Crewly Cloud`).toBe('Sign in to ForOne Cloud');
		} finally {
			if (before === undefined) delete process.env[BRAND_ENV];
			else process.env[BRAND_ENV] = before;
		}
	});

	it('spells example commands the way the program was run', () => {
		expect(commandText('requires `crewly cloud login`', 'for1')).toBe('requires `for1 cloud login`');
		expect(commandText('run `crewly`', 'for1')).toBe('run `for1`');
		expect(commandText('see `~/.crewly/logs` and crewly.json', 'for1')).toBe('see `~/.crewly/logs` and crewly.json');
		expect(commandText('requires `crewly cloud login`', 'crewly')).toBe('requires `crewly cloud login`');
	});

	it('leaves a name inside an identifier alone', () => {
		expect(brandText('every other address must send it (Bearer / X-Crewly-Token / crewly_token cookie)', 'forone')).toBe('every other address must send it (Bearer / X-Crewly-Token / crewly_token cookie)');
		expect(brandText('Crewly reads the Crewly-Signature header; Crewly-managed teams', 'forone')).toBe('ForOne OS reads the Crewly-Signature header; ForOne OS-managed teams');
		// An installed Slack app keeps its handle when the product is renamed.
		expect(brandText('Add the Crewly app here: type `/invite @Crewly`', 'forone')).toBe('Add the ForOne OS app here: type `/invite @Crewly`');
	});

	it('tells an agent the earlier name only when the name has changed', () => {
		expect(formerNameNote('crewly')).toBe('');
		const note = formerNameNote('forone');
		expect(note).toContain('ForOne OS was named Crewly until 2027');
		expect(note).toContain('`~/.crewly`');
	});

	it('under the first name every address stays as written', () => {
		for (const url of ['https://crewlyai.com', 'https://crewlyai.com/pricing', 'https://api.crewlyai.com/v1', 'https://apps.crewlyai.com/abc']) {
			expect(brandUrl(url, 'crewly')).toBe(url);
			expect(brandUrl(url)).toBe(url);
		}
	});

	it('under the new name the site, the Cloud API and the apps are at its own domain', () => {
		expect(brandUrl('https://crewlyai.com', 'forone')).toBe('https://os.for1.ai');
		expect(brandUrl('https://crewlyai.com/portal/next/browser?session=a', 'forone')).toBe('https://os.for1.ai/portal/next/browser?session=a');
		expect(brandUrl('https://crewlyai.com?x=1', 'forone')).toBe('https://os.for1.ai?x=1');
		expect(brandUrl('https://api.crewlyai.com', 'forone')).toBe('https://api.for1.ai');
		expect(brandUrl('https://api.crewlyai.com/api/cloud/google/workspace/callback', 'forone')).toBe('https://api.for1.ai/api/cloud/google/workspace/callback');
		expect(brandUrl('https://apps.crewlyai.com/28au74d9cj', 'forone')).toBe('https://apps.for1.ai/28au74d9cj');
		expect(Object.values(BRAND_ADDRESSES.forone).every((url) => !url.includes('crewly'))).toBe(true);
	});

	it('leaves every other address alone, a look-alike included', () => {
		for (const url of ['https://crewlyai.com.evil.com/x', 'https://crewlyai.community/x', 'https://raw.githubusercontent.com/stevehuang0115/crewly/main/x', 'http://localhost:8787/api', 'https://www.crewlyai.com/x', 'not a url']) {
			expect(brandUrl(url, 'forone')).toBe(url);
		}
	});
});
