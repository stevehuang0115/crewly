/**
 * An API key sealed in the owner's browser for this machine only.
 *
 * The portal reaches a machine through the Cloud relay, which queues what it
 * carries. So a key typed on crewlyai.com is encrypted in the page to a
 * public key this process made, and only this process can open it: the relay
 * carries ciphertext. The pair lives in memory and is new on every start, so
 * a queued copy can never be opened later.
 *
 * What this does not cover: the page and the public key both come from the
 * Cloud, so it protects against a key being stored, logged or read in
 * passing, not against a Cloud that serves a different page.
 *
 * The box: ephemeral ECDH P-256 (every browser's WebCrypto has it), HKDF
 * SHA-256, AES-256-GCM, with the login it is for as additional data, so a box
 * cannot be moved to another login.
 *
 * @module services/harness/sealed-key-box
 */

import { brandText } from '../../../../config/brand.js';
import { createDecipheriv, createECDH, createHash, hkdfSync, type ECDH } from 'crypto';

/** What the page needs to seal a key. */
export interface KeyBoxPublic {
	/** Names the pair; a restart changes it */
	keyId: string;
	/** Base64 of the uncompressed P-256 point */
	publicKey: string;
}

/** A sealed key as the page sends it; every field but `keyId` is base64. */
export interface SealedKey {
	keyId: string;
	/** The page's one-time public key, an uncompressed P-256 point */
	eph: string;
	iv: string;
	/** Ciphertext followed by the 16-byte tag (as WebCrypto returns it) */
	ct: string;
}

/** Why a sealed key was refused; the message is for the owner. */
export class SealedKeyError extends Error {}

/** Domain separation of the derived key; the page uses the same text. */
export const SEALED_KEY_INFO = 'crewly-sealed-api-key-v1';
const CURVE = 'prime256v1';
const POINT_BYTES = 65;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Longest ciphertext taken: no vendor's key is near this. */
const MAX_CT_BYTES = 2048;

/**
 * The text a box is bound to.
 *
 * @param runtime - Runtime the key is for
 * @param name - The login's name; empty for a runtime's single key
 * @returns The additional data
 */
export function sealedKeyBinding(runtime: string, name: string): string {
	return `${runtime}\n${name}`;
}

/** Opens keys sealed for this process. */
export class SealedKeyBox {
	private pair: { ecdh: ECDH; pub: KeyBoxPublic } | null = null;

	/**
	 * The public half (made on first use).
	 *
	 * @returns What the page needs
	 */
	publicBox(): KeyBoxPublic {
		return this.keys().pub;
	}

	/**
	 * Open a sealed key.
	 *
	 * @param sealed - What the page sent
	 * @param runtime - Runtime the request is for
	 * @param name - Login the request is for
	 * @returns The key
	 * @throws SealedKeyError when it is malformed, for another process, or for another login
	 */
	open(sealed: unknown, runtime: string, name: string): string {
		const s = sealed as Partial<Record<keyof SealedKey, unknown>> | null;
		if (!s || typeof s !== 'object' || [s.keyId, s.eph, s.iv, s.ct].some((v) => typeof v !== 'string')) throw new SealedKeyError('The sealed API key is incomplete. Try again.');
		const { ecdh, pub } = this.keys();
		if (s.keyId !== pub.keyId) throw new SealedKeyError(brandText('Crewly restarted in between. Save the key again.'));
		const [eph, iv, ct] = [s.eph, s.iv, s.ct].map((v) => Buffer.from(v as string, 'base64'));
		if (eph.length !== POINT_BYTES || iv.length !== IV_BYTES || ct.length <= TAG_BYTES || ct.length > MAX_CT_BYTES) throw new SealedKeyError('The sealed API key is incomplete. Try again.');
		try {
			const key = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(eph), Buffer.alloc(0), SEALED_KEY_INFO, 32));
			const open = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
			open.setAAD(Buffer.from(sealedKeyBinding(runtime, name), 'utf8'));
			open.setAuthTag(ct.subarray(ct.length - TAG_BYTES));
			return Buffer.concat([open.update(ct.subarray(0, ct.length - TAG_BYTES)), open.final()]).toString('utf8');
		} catch {
			throw new SealedKeyError('The sealed API key could not be opened. Try again.');
		}
	}

	private keys(): { ecdh: ECDH; pub: KeyBoxPublic } {
		if (!this.pair) {
			const ecdh = createECDH(CURVE);
			const point = ecdh.generateKeys();
			this.pair = { ecdh, pub: { keyId: createHash('sha256').update(point).digest('hex').slice(0, 16), publicKey: point.toString('base64') } };
		}
		return this.pair;
	}
}

let box: SealedKeyBox | null = null;

/**
 * This process's box.
 *
 * @returns The shared instance
 */
export function getSealedKeyBox(): SealedKeyBox {
	box ??= new SealedKeyBox();
	return box;
}
