/**
 * Crypto primitives of key sync (Node `crypto` only).
 *
 * Each machine has an Ed25519 signing pair and an X25519 box pair. Values
 * travel in an ECIES-style sealed box: ephemeral X25519 + HKDF-SHA-256 +
 * AES-256-GCM, with the envelope header as AAD, then signed with Ed25519.
 * See specs/2026-12-02-settings-key-sync.md section 3.1.
 *
 * @module services/keysync/keysync-crypto
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as edSign,
  verify as edVerify,
} from 'crypto';
import { KEYSYNC_CONSTANTS as K } from '../../constants.js';

/** A machine's key material; every field is base64 of DER. */
export interface MachineKeyMaterial {
  signPriv: string;
  signPub: string;
  boxPriv: string;
  boxPub: string;
}

/** The header of an envelope, authenticated as AAD. */
export interface SealHeader {
  v: number;
  id: string;
  type: string;
  accountId: string;
  from: { machineId: string; keyId: string };
  to: { machineId: string; keyId: string };
  seq: number;
  createdAt: string;
  /** Base64 ephemeral X25519 public key (set by {@link sealBox}). */
  eph: string;
}

/** The sealed parts of an envelope. */
export interface SealedParts {
  eph: string;
  iv: string;
  ct: string;
  tag: string;
}

/** AES-256-GCM sizes of the sealed box: 12-byte IV, 16-byte tag. */
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

const b64 = (b: Buffer): string => b.toString('base64');
const unb64 = (s: string): Buffer => Buffer.from(s, 'base64');

/**
 * Deterministic JSON: object keys sorted, no whitespace.
 *
 * @param value - A JSON value
 * @returns Canonical text
 */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
}

/**
 * Generate a machine's two key pairs.
 *
 * @returns Base64 DER keys (private halves are PKCS8, public halves SPKI)
 */
export function generateMachineKeys(): MachineKeyMaterial {
  const sign = generateKeyPairSync('ed25519');
  const box = generateKeyPairSync('x25519');
  return {
    signPriv: b64(sign.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer),
    signPub: b64(sign.publicKey.export({ type: 'spki', format: 'der' }) as Buffer),
    boxPriv: b64(box.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer),
    boxPub: b64(box.publicKey.export({ type: 'spki', format: 'der' }) as Buffer),
  };
}

function digestOfPublicKeys(signPub: string, boxPub: string): Buffer {
  return createHash('sha256').update(unb64(signPub)).update(unb64(boxPub)).digest();
}

/**
 * Key id of a machine: hex of SHA-256(signPubDer || boxPubDer), first 16 chars.
 *
 * @param signPub - Base64 SPKI of the signing key
 * @param boxPub - Base64 SPKI of the box key
 * @returns The key id
 */
export function computeKeyId(signPub: string, boxPub: string): string {
  return digestOfPublicKeys(signPub, boxPub).toString('hex').slice(0, K.KEY_ID_HEX_LENGTH);
}

/**
 * Fingerprint the owner compares on two screens: the first 80 bits of the
 * same digest as 4 groups of 4 base32 characters.
 *
 * @param signPub - Base64 SPKI of the signing key
 * @param boxPub - Base64 SPKI of the box key
 * @returns For example `ABCD-EFGH-JKLM-NPQR`
 */
export function computeFingerprint(signPub: string, boxPub: string): string {
  const digest = digestOfPublicKeys(signPub, boxPub);
  let bits = '';
  for (const byte of digest.subarray(0, K.FINGERPRINT_BITS / 8)) bits += byte.toString(2).padStart(8, '0');
  let chars = '';
  for (let i = 0; i < bits.length; i += 5) chars += K.FINGERPRINT_ALPHABET[parseInt(bits.slice(i, i + 5), 2)];
  const groups: string[] = [];
  for (let i = 0; i < chars.length; i += K.FINGERPRINT_GROUP) groups.push(chars.slice(i, i + K.FINGERPRINT_GROUP));
  return groups.join('-');
}

/**
 * Sign bytes with an Ed25519 private key.
 *
 * @param signPriv - Base64 PKCS8 private key
 * @param data - What to sign
 * @returns Base64 signature
 */
export function signBytes(signPriv: string, data: Buffer): string {
  return b64(edSign(null, data, createPrivateKey({ key: unb64(signPriv), format: 'der', type: 'pkcs8' })));
}

/**
 * Verify an Ed25519 signature; never throws.
 *
 * @param signPub - Base64 SPKI public key
 * @param data - The signed bytes
 * @param signature - Base64 signature
 * @returns true when valid
 */
export function verifyBytes(signPub: string, data: Buffer, signature: string): boolean {
  try {
    return edVerify(null, data, createPublicKey({ key: unb64(signPub), format: 'der', type: 'spki' }), unb64(signature));
  } catch {
    return false;
  }
}

/**
 * Sign a JSON payload (canonical form).
 *
 * @param signPriv - Base64 PKCS8 signing key
 * @param payload - Any JSON value
 * @returns Base64 signature
 */
export function signJson(signPriv: string, payload: unknown): string {
  return signBytes(signPriv, Buffer.from(canonical(payload), 'utf8'));
}

/**
 * Verify a signature over a JSON payload (canonical form).
 *
 * @param signPub - Base64 SPKI public key
 * @param payload - The signed JSON value
 * @param signature - Base64 signature
 * @returns true when valid
 */
export function verifyJson(signPub: string, payload: unknown, signature: string): boolean {
  return verifyBytes(signPub, Buffer.from(canonical(payload), 'utf8'), signature);
}

/**
 * Zero-pad plaintext to the next multiple of the block size so Cloud cannot
 * read a value's length from the envelope size.
 *
 * @param data - Plaintext bytes
 * @returns Padded bytes
 * @throws When the plaintext is larger than the envelope limit
 */
export function padPlaintext(data: Buffer): Buffer {
  if (data.length > K.MAX_PLAINTEXT_BYTES) throw new Error('keysync plaintext too large');
  const size = Math.max(K.PAD_BLOCK_BYTES, Math.ceil(data.length / K.PAD_BLOCK_BYTES) * K.PAD_BLOCK_BYTES);
  const out = Buffer.alloc(size);
  data.copy(out);
  return out;
}

/**
 * Remove the zero padding (the plaintext is JSON, so it never ends in NUL).
 *
 * @param data - Padded bytes
 * @returns Plaintext bytes
 */
export function unpadPlaintext(data: Buffer): Buffer {
  let end = data.length;
  while (end > 0 && data[end - 1] === 0) end--;
  return data.subarray(0, end);
}

function deriveKey(shared: Buffer, ephPub: Buffer, recipientPub: Buffer): Buffer {
  const salt = Buffer.concat([ephPub, recipientPub]);
  return Buffer.from(hkdfSync('sha256', shared, salt, K.HKDF_INFO, 32));
}

/**
 * Header bytes used as the AEAD's AAD: canonical JSON of the whole header.
 *
 * @param header - The envelope header (with `eph`)
 * @returns AAD bytes
 */
export function headerAad(header: SealHeader): Buffer {
  return Buffer.from(canonical(header), 'utf8');
}

/**
 * Seal a plaintext to a recipient's box key. The header (without `eph`) is
 * completed with a fresh ephemeral public key and authenticated as AAD.
 *
 * @param header - Header fields without `eph`
 * @param plaintext - Bytes to seal (padded here)
 * @param recipientBoxPub - Base64 SPKI of the recipient's box key
 * @returns The finished header and the sealed parts
 */
export function sealBox(
  header: Omit<SealHeader, 'eph'>,
  plaintext: Buffer,
  recipientBoxPub: string,
): { header: SealHeader; parts: SealedParts } {
  const eph = generateKeyPairSync('x25519');
  const ephPubDer = eph.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const recipientDer = unb64(recipientBoxPub);
  const shared = diffieHellman({
    privateKey: eph.privateKey,
    publicKey: createPublicKey({ key: recipientDer, format: 'der', type: 'spki' }),
  });
  const key = deriveKey(shared, ephPubDer, recipientDer);
  const full: SealHeader = { ...header, eph: b64(ephPubDer) };
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_BYTES });
  cipher.setAAD(headerAad(full));
  const ct = Buffer.concat([cipher.update(padPlaintext(plaintext)), cipher.final()]);
  return { header: full, parts: { eph: full.eph, iv: b64(iv), ct: b64(ct), tag: b64(cipher.getAuthTag()) } };
}

/**
 * Open a sealed box with the recipient's box private key.
 *
 * @param header - The envelope header (AAD)
 * @param parts - `iv`, `ct`, `tag` (and `eph`, which must equal the header's)
 * @param boxPriv - Base64 PKCS8 box private key
 * @param boxPub - Base64 SPKI box public key of the same machine
 * @returns The unpadded plaintext
 * @throws On any tampering (header, ct, tag) or a wrong key
 */
export function openBox(header: SealHeader, parts: SealedParts, boxPriv: string, boxPub: string): Buffer {
  if (parts.eph !== header.eph) throw new Error('keysync header mismatch');
  const iv = unb64(parts.iv);
  const tag = unb64(parts.tag);
  // exact sizes first: Node would accept a shorter GCM tag, which weakens the authentication
  if (iv.length !== GCM_IV_BYTES || tag.length !== GCM_TAG_BYTES) throw new Error('keysync bad iv or tag length');
  const ephDer = unb64(header.eph);
  const shared = diffieHellman({
    privateKey: createPrivateKey({ key: unb64(boxPriv), format: 'der', type: 'pkcs8' }),
    publicKey: createPublicKey({ key: ephDer, format: 'der', type: 'spki' }),
  });
  const key = deriveKey(shared, ephDer, unb64(boxPub));
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_BYTES });
  decipher.setAAD(headerAad(header));
  decipher.setAuthTag(tag);
  return unpadPlaintext(Buffer.concat([decipher.update(unb64(parts.ct)), decipher.final()]));
}

/**
 * Bytes covered by an envelope signature: header, iv, ct, tag.
 *
 * @param header - The envelope header
 * @param parts - The sealed parts
 * @returns Bytes to sign or verify
 */
export function envelopeSigBytes(header: SealHeader, parts: SealedParts): Buffer {
  return Buffer.concat([headerAad(header), Buffer.from('\n'), unb64(parts.iv), unb64(parts.ct), unb64(parts.tag)]);
}

/**
 * Text a machine signs to prove it owns the keys it registers.
 *
 * @param machineId - The machine id
 * @param keyId - The key id
 * @param deviceName - The device name
 * @returns The registration text
 */
export function registrationText(machineId: string, keyId: string, deviceName: string): string {
  return `${K.REGISTER_SIGNATURE_PREFIX}|${machineId}|${keyId}|${deviceName}`;
}
