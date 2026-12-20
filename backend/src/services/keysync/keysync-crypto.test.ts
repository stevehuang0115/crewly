import { createPrivateKey, createPublicKey } from 'crypto';
import {
  canonical, computeFingerprint, computeKeyId, envelopeSigBytes, generateMachineKeys, openBox, padPlaintext,
  registrationText, sealBox, signBytes, signJson, unpadPlaintext, verifyBytes, verifyJson, SealHeader,
} from './keysync-crypto.js';

const header = (to: { machineId: string; keyId: string }): Omit<SealHeader, 'eph'> => ({
  v: 1, id: 'env-1', type: 'apply', accountId: 'acct', from: { machineId: 'A', keyId: 'aaaaaaaaaaaaaaaa' },
  to, seq: 1, createdAt: '2026-12-02T06:00:00.000Z',
});

describe('keysync-crypto', () => {
  const a = generateMachineKeys();
  const b = generateMachineKeys();
  const toB = { machineId: 'B', keyId: computeKeyId(b.signPub, b.boxPub) };

  describe('known answers', () => {
    it('Ed25519 matches RFC 8032 test 1 (empty message, fixed seed)', () => {
      const seed = Buffer.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex');
      const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]).toString('base64');
      const sig = signBytes(pkcs8, Buffer.alloc(0));
      expect(Buffer.from(sig, 'base64').toString('hex')).toBe(
        'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
      );
      const pub = createPublicKey(createPrivateKey({ key: Buffer.from(pkcs8, 'base64'), format: 'der', type: 'pkcs8' }))
        .export({ type: 'spki', format: 'der' }).toString('base64');
      expect(verifyBytes(pub, Buffer.alloc(0), sig)).toBe(true);
    });

    it('key id and fingerprint of fixed public keys are stable', () => {
      const sp = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.alloc(32, 1)]).toString('base64');
      const bp = Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), Buffer.alloc(32, 2)]).toString('base64');
      // independent computation (python hashlib), not this module
      expect(computeKeyId(sp, bp)).toBe('e0fd02cb9c4c8082');
      expect(computeFingerprint(sp, bp)).toBe('6D8S-FU66-KUAJ-F64J');
    });

    it('fingerprint changes when either key changes', () => {
      expect(computeFingerprint(a.signPub, a.boxPub)).not.toBe(computeFingerprint(a.signPub, b.boxPub));
      expect(computeFingerprint(a.signPub, a.boxPub)).not.toBe(computeFingerprint(b.signPub, a.boxPub));
    });
  });

  describe('sealed box', () => {
    it('round trips and pads to 512 bytes', () => {
      const { header: h, parts } = sealBox(header(toB), Buffer.from('{"changes":[]}'), b.boxPub);
      expect(Buffer.from(parts.ct, 'base64').length).toBe(512);
      expect(openBox(h, parts, b.boxPriv, b.boxPub).toString()).toBe('{"changes":[]}');
    });

    it('hides the plaintext length inside one block', () => {
      const s1 = sealBox(header(toB), Buffer.from('x'.repeat(10)), b.boxPub).parts.ct.length;
      const s2 = sealBox(header(toB), Buffer.from('x'.repeat(400)), b.boxPub).parts.ct.length;
      expect(s1).toBe(s2);
    });

    it('uses a fresh ephemeral key and iv every time', () => {
      const x = sealBox(header(toB), Buffer.from('{}'), b.boxPub);
      const y = sealBox(header(toB), Buffer.from('{}'), b.boxPub);
      expect(x.parts.eph).not.toBe(y.parts.eph);
      expect(x.parts.iv).not.toBe(y.parts.iv);
    });

    const flip = (s: string): string => {
      const buf = Buffer.from(s, 'base64');
      buf[0] ^= 1;
      return buf.toString('base64');
    };

    it.each([
      ['ct', (h: SealHeader, p: any) => [h, { ...p, ct: flip(p.ct) }]],
      ['tag', (h: SealHeader, p: any) => [h, { ...p, tag: flip(p.tag) }]],
      ['iv', (h: SealHeader, p: any) => [h, { ...p, iv: flip(p.iv) }]],
      ['header seq', (h: SealHeader, p: any) => [{ ...h, seq: h.seq + 1 }, p]],
      ['header recipient machine', (h: SealHeader, p: any) => [{ ...h, to: { ...h.to, machineId: 'C' } }, p]],
      ['header recipient key id', (h: SealHeader, p: any) => [{ ...h, to: { ...h.to, keyId: 'ffffffffffffffff' } }, p]],
      ['header type', (h: SealHeader, p: any) => [{ ...h, type: 'snapshot' }, p]],
    ])('fails closed when %s is tampered', (_name, mutate) => {
      const { header: h, parts } = sealBox(header(toB), Buffer.from('{"a":1}'), b.boxPub);
      const [h2, p2] = mutate(h, parts) as [SealHeader, typeof parts];
      expect(() => openBox(h2, p2, b.boxPriv, b.boxPub)).toThrow();
    });

    it('rejects an iv that is not 12 bytes and a tag that is not 16 bytes before any decryption', () => {
      const { header: h, parts } = sealBox(header(toB), Buffer.from('{"a":1}'), b.boxPub);
      const cut = (x: string, n: number): string => Buffer.from(x, 'base64').subarray(0, n).toString('base64');
      const longer = (x: string): string => Buffer.concat([Buffer.from(x, 'base64'), Buffer.alloc(4)]).toString('base64');
      expect(() => openBox(h, { ...parts, tag: cut(parts.tag, 8) }, b.boxPriv, b.boxPub)).toThrow('bad iv or tag length');
      expect(() => openBox(h, { ...parts, tag: cut(parts.tag, 4) }, b.boxPriv, b.boxPub)).toThrow('bad iv or tag length');
      expect(() => openBox(h, { ...parts, tag: longer(parts.tag) }, b.boxPriv, b.boxPub)).toThrow('bad iv or tag length');
      expect(() => openBox(h, { ...parts, iv: longer(parts.iv) }, b.boxPriv, b.boxPub)).toThrow('bad iv or tag length');
      expect(() => openBox(h, { ...parts, iv: cut(parts.iv, 8) }, b.boxPriv, b.boxPub)).toThrow('bad iv or tag length');
      expect(openBox(h, parts, b.boxPriv, b.boxPub).toString()).toBe('{"a":1}');
    });

    it('fails for the wrong recipient key', () => {
      const { header: h, parts } = sealBox(header(toB), Buffer.from('{}'), b.boxPub);
      expect(() => openBox(h, parts, a.boxPriv, a.boxPub)).toThrow();
    });

    it('rejects an oversized plaintext', () => {
      expect(() => padPlaintext(Buffer.alloc(16 * 1024 + 1, 1))).toThrow('too large');
    });
  });

  describe('signatures', () => {
    it('a flipped bit in header, iv, ct or tag breaks the envelope signature', () => {
      const { header: h, parts } = sealBox(header(toB), Buffer.from('{}'), b.boxPub);
      const sig = signBytes(a.signPriv, envelopeSigBytes(h, parts));
      expect(verifyBytes(a.signPub, envelopeSigBytes(h, parts), sig)).toBe(true);
      expect(verifyBytes(a.signPub, envelopeSigBytes({ ...h, seq: 2 }, parts), sig)).toBe(false);
      const ct = Buffer.from(parts.ct, 'base64'); ct[3] ^= 1;
      expect(verifyBytes(a.signPub, envelopeSigBytes(h, { ...parts, ct: ct.toString('base64') }), sig)).toBe(false);
      expect(verifyBytes(b.signPub, envelopeSigBytes(h, parts), sig)).toBe(false);
    });

    it('JSON signatures ignore key order and fail on any change', () => {
      const sig = signJson(a.signPriv, { x: 1, y: [1, 2] });
      expect(verifyJson(a.signPub, { y: [1, 2], x: 1 }, sig)).toBe(true);
      expect(verifyJson(a.signPub, { x: 2, y: [1, 2] }, sig)).toBe(false);
    });

    it('verify never throws on garbage', () => {
      expect(verifyBytes('not-a-key', Buffer.alloc(1), 'x')).toBe(false);
    });
  });

  it('canonical sorts keys and drops undefined', () => {
    expect(canonical({ b: 1, a: { d: undefined, c: [2, { z: 1, y: 2 }] } })).toBe('{"a":{"c":[2,{"y":2,"z":1}]},"b":1}');
  });

  it('pad and unpad', () => {
    expect(padPlaintext(Buffer.from('{}')).length).toBe(512);
    expect(padPlaintext(Buffer.alloc(513, 1)).length).toBe(1024);
    expect(unpadPlaintext(padPlaintext(Buffer.from('{"a":1}'))).toString()).toBe('{"a":1}');
  });

  it('registration text is the contract string', () => {
    expect(registrationText('m', 'k', 'Mac')).toBe('crewly-keysync-register-v1|m|k|Mac');
  });
});
