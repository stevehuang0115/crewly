/**
 * Checks Cloud's signature on relayed messages. A relay payload's outer
 * fields are written by whoever sent it, so a signed message is judged only
 * on the signed bytes.
 *
 * Until {@link RELAY_SIGNATURE_CONSTANTS.ENFORCE} is on, results are only
 * logged and messages pass unchanged.
 *
 * @module services/cloud/relay-signature
 */

import { createPublicKey, verify } from 'crypto';
import { readFileSync } from 'fs';
import { RELAY_SIGNATURE_CONSTANTS as C } from '../../constants.js';
import { atomicWriteFileSync } from '../../utils/file-io.utils.js';
import type { ComponentLogger } from '../core/logger.service.js';

/** Who Cloud says the content came from. */
export type RelayOrigin = 'slack' | 'owner' | 'instance';

/** The signed claims of a relay message. */
export interface RelayClaims {
	v: number;
	type: string;
	account: string;
	targetQueueId: string;
	eventId: string;
	issuedAt: number;
	origin: RelayOrigin;
	data: unknown;
	replyTo?: string;
}

/** What to do with a message. */
export type RelayVerdict =
	/** Deliver as received */
	| { action: 'pass' }
	/** Deliver the signed content instead of the received one */
	| { action: 'use'; data: unknown; replyTo?: string }
	| { action: 'drop'; reason: string };

/** Dependencies of {@link RelaySignatureGate}. */
export interface RelaySignatureDeps {
	/** This account's id, from the machine's own session */
	accountId: () => string | null;
	/** Queue ids that are this machine */
	queueIds: () => string[];
	/** Where seen event ids are kept across restarts */
	storeFile: () => string;
	keys?: Readonly<Record<string, string>>;
	enforce?: boolean;
	now?: () => number;
	logger?: Pick<ComponentLogger, 'info' | 'warn'>;
}

/**
 * Verify signatures, addressing, age and repeats of relay messages.
 */
export class RelaySignatureGate {
	private seen: Map<string, number> | null = null;
	private readonly keys: Readonly<Record<string, string>>;
	private readonly enforce: boolean;
	private readonly now: () => number;

	/**
	 * @param deps - Identity, storage and test seams
	 */
	constructor(private readonly deps: RelaySignatureDeps) {
		this.keys = deps.keys ?? C.PUBLIC_KEYS;
		this.enforce = deps.enforce ?? C.ENFORCE;
		this.now = deps.now ?? Date.now;
	}

	/**
	 * Judge one relay message.
	 *
	 * A Slack event needs a valid signature once enforced. A portal request is
	 * checked when it carries one; unsigned requests still pass, because the
	 * phone app cannot ask Cloud to sign yet.
	 *
	 * @param type - Outer message type
	 * @param signed - The wrapper's `signed` field, if any
	 * @returns What to do with it
	 */
	check(type: string, signed: unknown): RelayVerdict {
		const isEvent = type === 'slack_event';
		const isRequest = type === 'api_request' || type === 'chat_request';
		// A tool call from another computer: it runs a program here, so it counts only with Cloud's signature.
		const isCall = type === 'connection_call';
		if (!isEvent && !isRequest && !isCall) return { action: 'pass' };
		if (isRequest && signed === undefined) return { action: 'pass' };

		const result = this.verify(type, signed);
		if (!this.enforce && !isCall) {
			if (signed !== undefined) this.deps.logger?.info('Relay signature checked (not enforced)', { type, result: typeof result === 'string' ? result : 'ok' });
			return { action: 'pass' };
		}
		if (typeof result === 'string') {
			this.deps.logger?.warn('Dropped a relay message that Cloud did not sign for this machine', { type, reason: result });
			return { action: 'drop', reason: result };
		}
		return { action: 'use', data: result.data, ...(result.replyTo ? { replyTo: result.replyTo } : {}) };
	}

	/** The claims, or why they are not accepted. A good message is remembered. */
	private verify(type: string, signed: unknown): RelayClaims | string {
		const s = signed as { kid?: unknown; body?: unknown; sig?: unknown } | undefined;
		if (!s || typeof s.kid !== 'string' || typeof s.body !== 'string' || typeof s.sig !== 'string') return 'unsigned';
		const spki = Object.prototype.hasOwnProperty.call(this.keys, s.kid) ? this.keys[s.kid] : undefined;
		if (!spki) return 'unknown_key';
		const bytes = Buffer.from(s.body, 'base64url');
		let claims: RelayClaims;
		try {
			const key = createPublicKey({ key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki' });
			if (!verify(null, bytes, key, Buffer.from(s.sig, 'base64url'))) return 'bad_signature';
			claims = JSON.parse(bytes.toString('utf8')) as RelayClaims;
		} catch {
			return 'bad_signature';
		}
		if (claims.v !== C.VERSION || claims.type !== type || typeof claims.eventId !== 'string' || !claims.eventId) return 'wrong_type';
		if (claims.account !== this.deps.accountId()) return 'wrong_account';
		if (!this.deps.queueIds().includes(claims.targetQueueId)) return 'wrong_machine';
		const maxAge = type === 'slack_event' ? C.EVENT_MAX_AGE_MS : C.REQUEST_MAX_AGE_MS;
		const age = this.now() - claims.issuedAt;
		if (!(age <= maxAge && age >= -C.CLOCK_SKEW_MS)) return 'stale';
		if (type === 'connection_call') return claims.origin === 'instance' && claims.replyTo ? this.once(claims, maxAge) : 'wrong_origin';
		if (type !== 'slack_event') return claims.origin === 'owner' && claims.replyTo ? this.once(claims, maxAge) : 'wrong_origin';
		if (claims.origin === 'instance') {
			// Content a machine supplied: only the shapes that never speak for the owner.
			const data = claims.data as { handoffTo?: unknown; roomJoin?: unknown; roomJoinResult?: unknown } | null;
			if (!data?.handoffTo && !data?.roomJoin && !data?.roomJoinResult) return 'wrong_origin';
		} else if (claims.origin !== 'slack') {
			return 'wrong_origin';
		}
		return this.once(claims, maxAge);
	}

	/** Remember the event for as long as it could still be accepted. */
	private once(claims: RelayClaims, maxAge: number): RelayClaims | string {
		const seen = this.load();
		const key = `${claims.type}:${claims.eventId}`;
		const now = this.now();
		for (const [k, expiresAt] of seen) if (expiresAt < now) seen.delete(k);
		if (seen.has(key)) return 'repeated';
		seen.set(key, claims.issuedAt + maxAge + C.CLOCK_SKEW_MS);
		if (seen.size > C.SEEN_MAX) {
			const soonest = [...seen].sort((a, b) => a[1] - b[1]).slice(0, seen.size - C.SEEN_MAX);
			for (const [k] of soonest) seen.delete(k);
		}
		try {
			atomicWriteFileSync(this.deps.storeFile(), JSON.stringify(Object.fromEntries(seen)), { mode: 0o600 });
		} catch (error) {
			this.deps.logger?.warn('Could not save seen relay events', { error: error instanceof Error ? error.message : String(error) });
		}
		return claims;
	}

	private load(): Map<string, number> {
		if (this.seen) return this.seen;
		try {
			const raw = JSON.parse(readFileSync(this.deps.storeFile(), 'utf8')) as Record<string, number>;
			this.seen = new Map(Object.entries(raw).filter(([, v]) => typeof v === 'number'));
		} catch {
			this.seen = new Map();
		}
		return this.seen;
	}
}
