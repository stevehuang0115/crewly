/**
 * Seals a key the way the portal's page does (WebCrypto), for tests.
 *
 * @module services/harness/sealed-key-box.testing
 */

import { webcrypto } from 'crypto';
import { SEALED_KEY_INFO, sealedKeyBinding, type KeyBoxPublic, type SealedKey } from './sealed-key-box.js';

/**
 * Seal a key for a machine.
 *
 * @param box - The machine's public box
 * @param runtime - Runtime the key is for
 * @param name - Login the key is for
 * @param apiKey - The key
 * @returns The sealed key
 */
export async function sealForTests(box: KeyBoxPublic, runtime: string, name: string, apiKey: string): Promise<SealedKey> {
	const { subtle } = webcrypto;
	const utf8 = new TextEncoder();
	const b64 = (b: ArrayBuffer | Uint8Array): string => Buffer.from(b as Uint8Array).toString('base64');
	const theirs = await subtle.importKey('raw', Buffer.from(box.publicKey, 'base64'), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
	const mine = (await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as webcrypto.CryptoKeyPair;
	const secret = await subtle.deriveBits({ name: 'ECDH', public: theirs }, mine.privateKey, 256);
	const base = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
	const key = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8.encode(SEALED_KEY_INFO) }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
	const iv = webcrypto.getRandomValues(new Uint8Array(12));
	const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(sealedKeyBinding(runtime, name)) }, key, utf8.encode(apiKey));
	return { keyId: box.keyId, eph: b64(await subtle.exportKey('raw', mine.publicKey)), iv: b64(iv), ct: b64(ct) };
}
