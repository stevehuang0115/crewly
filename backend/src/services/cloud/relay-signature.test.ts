import { createPublicKey, generateKeyPairSync, sign } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RELAY_SIGNATURE_CONSTANTS } from '../../constants.js';
import { RelaySignatureGate, type RelayClaims, type RelaySignatureDeps } from './relay-signature.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const KEYS = { r1: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

/**
 * Sign claims as Cloud does.
 *
 * @param over - Claim overrides
 * @returns The wire `signed` field
 */
function signed(over: Partial<RelayClaims> = {}) {
	const claims = { v: 1, type: 'slack_event', account: 'acc', targetQueueId: 'q', eventId: 'Ev1', issuedAt: NOW, origin: 'slack', data: { eventId: 'Ev1' }, ...over };
	const bytes = Buffer.from(JSON.stringify(claims));
	return { kid: 'r1', body: bytes.toString('base64url'), sig: sign(null, bytes, privateKey).toString('base64url') };
}

describe('RelaySignatureGate', () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'relay-sig-'));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	/**
	 * A gate for machine `q` of account `acc`.
	 *
	 * @param over - Dependency overrides
	 * @returns The gate
	 */
	const gate = (over: Partial<RelaySignatureDeps> = {}) =>
		new RelaySignatureGate({ accountId: () => 'acc', queueIds: () => ['q'], storeFile: () => join(dir, 'seen.json'), keys: KEYS, enforce: true, now: () => NOW, ...over });

	it('hands out the signed content', () => {
		expect(gate().check('slack_event', signed())).toEqual({ action: 'use', data: { eventId: 'Ev1' } });
		expect(gate().check('api_request', signed({ type: 'api_request', origin: 'owner', replyTo: 'portal', eventId: 'r1', data: { id: '1' } }))).toEqual({ action: 'use', data: { id: '1' }, replyTo: 'portal' });
	});

	it('a tool call from another computer counts only with Cloud\'s signature, even where others are not enforced yet', () => {
		const call = signed({ type: 'connection_call', origin: 'instance', replyTo: 'book', eventId: 'c1', data: { callId: 'x' } });
		expect(gate({ enforce: false }).check('connection_call', call)).toEqual({ action: 'use', data: { callId: 'x' }, replyTo: 'book' });
		expect(gate({ enforce: false }).check('connection_call', undefined)).toEqual({ action: 'drop', reason: 'unsigned' });
		expect(gate().check('connection_call', signed({ type: 'connection_call', origin: 'owner', replyTo: 'book', eventId: 'c2' }))).toEqual({ action: 'drop', reason: 'wrong_origin' });
		expect(gate().check('connection_call', call)).toEqual({ action: 'drop', reason: 'repeated' });
		expect(gate().check('connections_changed', undefined)).toEqual({ action: 'pass' });
	});

	it.each([
		['unsigned', undefined],
		['unknown_key', { ...signed(), kid: 'r2' }],
		['unknown_key', { ...signed(), kid: 'constructor' }],
		['bad_signature', { ...signed(), body: signed({ data: { forged: true } }).body }],
		['wrong_type', signed({ type: 'api_request' })],
		['wrong_account', signed({ account: 'other' })],
		['wrong_machine', signed({ targetQueueId: 'other' })],
		['stale', signed({ issuedAt: NOW - 25 * HOUR })],
		['stale', signed({ issuedAt: NOW + HOUR })],
		['wrong_origin', signed({ origin: 'owner' })],
		['wrong_origin', signed({ origin: 'instance' })],
	])('drops %s', (reason, wire) => {
		expect(gate().check('slack_event', wire)).toEqual({ action: 'drop', reason });
	});

	it('accepts a machine-supplied envelope only in the shapes that never speak for the owner', () => {
		for (const [i, data] of [{ handoffTo: 'a' }, { roomJoin: {} }, { roomJoinResult: {} }].entries()) {
			expect(gate().check('slack_event', signed({ origin: 'instance', eventId: `h${i}`, data })).action).toBe('use');
		}
	});

	it('takes an event once, also after a restart, for as long as it could be accepted', () => {
		expect(gate().check('slack_event', signed()).action).toBe('use');
		expect(gate({ now: () => NOW + 23 * HOUR }).check('slack_event', signed())).toEqual({ action: 'drop', reason: 'repeated' });
	});

	it('gives owner requests five minutes and needs the owner origin', () => {
		const request = (over: Partial<RelayClaims>) => signed({ type: 'chat_request', origin: 'owner', replyTo: 'p', ...over });
		expect(gate().check('chat_request', request({ issuedAt: NOW - 6 * 60_000 }))).toEqual({ action: 'drop', reason: 'stale' });
		expect(gate().check('chat_request', request({ origin: 'instance' }))).toEqual({ action: 'drop', reason: 'wrong_origin' });
	});

	it('lets unsigned requests and other message types through', () => {
		expect(gate().check('api_request', undefined)).toEqual({ action: 'pass' });
		expect(gate().check('chat_request', undefined)).toEqual({ action: 'pass' });
		expect(gate().check('talk_message', undefined)).toEqual({ action: 'pass' });
	});

	it('enforces slack_event signatures by default while passing unsigned requests through', () => {
		const defaultGate = new RelaySignatureGate({
			accountId: () => 'acc',
			queueIds: () => ['q'],
			storeFile: () => join(dir, 'seen.json'),
			keys: KEYS,
			now: () => NOW,
		});
		expect(RELAY_SIGNATURE_CONSTANTS.ENFORCE).toBe(true);
		expect(defaultGate.check('slack_event', undefined)).toEqual({ action: 'drop', reason: 'unsigned' });
		expect(defaultGate.check('slack_event', { ...signed(), body: signed({ data: { forged: true } }).body })).toEqual({ action: 'drop', reason: 'bad_signature' });
		expect(defaultGate.check('slack_event', signed())).toEqual({ action: 'use', data: { eventId: 'Ev1' } });
		expect(defaultGate.check('chat_request', undefined)).toEqual({ action: 'pass' });
		expect(defaultGate.check('api_request', undefined)).toEqual({ action: 'pass' });
	});

	it('changes nothing while not enforced', () => {
		const off = gate({ enforce: false });
		expect(off.check('slack_event', undefined)).toEqual({ action: 'pass' });
		expect(off.check('slack_event', { ...signed(), kid: 'r2' })).toEqual({ action: 'pass' });
		expect(off.check('slack_event', signed())).toEqual({ action: 'pass' });
	});

	it('pins Ed25519 public keys', () => {
		const pinned = Object.entries(RELAY_SIGNATURE_CONSTANTS.PUBLIC_KEYS);
		expect(pinned.map(([kid]) => kid)).toContain('r1');
		for (const [, spki] of pinned) {
			expect(createPublicKey({ key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType).toBe('ed25519');
		}
	});

	it('is not switched on without a pinned key', () => {
		expect(!RELAY_SIGNATURE_CONSTANTS.ENFORCE || Object.keys(RELAY_SIGNATURE_CONSTANTS.PUBLIC_KEYS).length > 0).toBe(true);
	});
});
