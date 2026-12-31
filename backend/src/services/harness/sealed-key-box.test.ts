/**
 * Tests for the sealed API key box.
 */

import { SealedKeyBox, SealedKeyError } from './sealed-key-box.js';
import { sealForTests } from './sealed-key-box.testing.js';

describe('SealedKeyBox', () => {
	it('opens a key the page sealed with WebCrypto, and the sealed form does not contain it', async () => {
		const box = new SealedKeyBox();
		const sealed = await sealForTests(box.publicBox(), 'claude-code', 'work', 'sk-ant-secret-value');
		expect(JSON.stringify(sealed)).not.toContain('secret');
		expect(Buffer.from(sealed.ct, 'base64').toString('latin1')).not.toContain('secret');
		expect(box.open(sealed, 'claude-code', 'work')).toBe('sk-ant-secret-value');
		expect(box.publicBox()).toEqual(box.publicBox());
	});

	it('refuses a key sealed for another login, another process, or changed on the way', async () => {
		const box = new SealedKeyBox();
		const sealed = await sealForTests(box.publicBox(), 'claude-code', 'work', 'sk-ant-secret-value');
		expect(() => box.open(sealed, 'claude-code', 'other')).toThrow(SealedKeyError);
		expect(() => box.open(sealed, 'codex-cli', 'work')).toThrow(SealedKeyError);
		expect(() => new SealedKeyBox().open(sealed, 'claude-code', 'work')).toThrow(/restarted/);
		const ct = Buffer.from(sealed.ct, 'base64');
		ct[0] ^= 1;
		expect(() => box.open({ ...sealed, ct: ct.toString('base64') }, 'claude-code', 'work')).toThrow(SealedKeyError);
	});

	it('refuses what is not a sealed key, without saying anything about it', () => {
		const box = new SealedKeyBox();
		const { keyId } = box.publicBox();
		for (const bad of [null, 'sk-ant-secret', {}, { keyId, eph: 'AA==', iv: 'AA==', ct: 'AA==' }, { keyId, eph: Buffer.alloc(65).toString('base64'), iv: Buffer.alloc(12).toString('base64'), ct: Buffer.alloc(40).toString('base64') }, { keyId, eph: Buffer.alloc(65).toString('base64'), iv: Buffer.alloc(12).toString('base64'), ct: Buffer.alloc(5000).toString('base64') }]) {
			expect(() => box.open(bad, 'claude-code', 'work')).toThrow(SealedKeyError);
		}
	});
});
