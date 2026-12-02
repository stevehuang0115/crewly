/**
 * Fetch failure description and fetch pool rebuild.
 *
 * Node's `fetch` keeps one process-wide connection pool (undici's global
 * dispatcher). When that pool holds dead sockets or a stuck lookup, every
 * later call fails with the same unhelpful `TypeError: fetch failed` while a
 * fresh process on the same machine works (2026-12-02, mac-mini: all Cloud
 * calls failed for an hour). This module does two things for that case:
 *
 * - {@link describeFetchFailure} reads the real reason off `error.cause`, so a
 *   log line can say `UND_ERR_CONNECT_TIMEOUT` instead of only `fetch failed`;
 * - {@link resetFetchDispatcher} swaps the global dispatcher for a new one of
 *   the same class and lets the old one finish its open requests.
 *
 * The swap uses the global slots undici documents for sharing a dispatcher
 * between versions, so no new dependency is needed. Node 22 to 24 keep the
 * `Agent` in `undici.globalDispatcher.1`; Node 26 keeps it in `.2` and puts
 * only a wrapper (which cannot be built without an argument) in `.1`. Checked
 * on Node 20, 22 and 26: after the swap `fetch` still answers. Before the
 * first `fetch` the slots are empty and there is nothing to rebuild.
 *
 * @module services/core/fetch-pool-reset
 */

import { NETWORK_STATUS_CONSTANTS } from '../../constants.js';

/** Slot where undici 7 and 8 (Node 26) keep the dispatcher that the built-in `fetch` uses. */
export const GLOBAL_DISPATCHER_SLOT_V2 = Symbol.for('undici.globalDispatcher.2');

/** Slot where older undici (Node 20 to 24) keeps it; on Node 26 it holds only a wrapper. */
export const GLOBAL_DISPATCHER_SLOT = Symbol.for('undici.globalDispatcher.1');

/** A failed fetch, reduced to what is safe and useful to log. */
export interface FetchFailureInfo {
	/** Error code from the cause chain (e.g. `UND_ERR_CONNECT_TIMEOUT`), if any */
	code?: string;
	/** Message with every URL removed and the length capped */
	message: string;
}

/** The slice of a dispatcher this module uses. */
interface DispatcherLike {
	close?: () => Promise<void> | void;
}

/**
 * Walk an error and its `cause` chain.
 *
 * @param error - Whatever was thrown
 * @returns The error objects, outermost first (at most 5)
 */
function causeChain(error: unknown): Array<{ code?: unknown; message?: unknown }> {
	const chain: Array<{ code?: unknown; message?: unknown }> = [];
	let current: unknown = error;
	for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
		chain.push(current as { code?: unknown; message?: unknown });
		current = (current as { cause?: unknown }).cause;
	}
	return chain;
}

/**
 * Describe a failed fetch for a log line: the code and message of the deepest
 * error that has one. URLs are removed from the message, because a URL can
 * carry a token in its query.
 *
 * @param error - Whatever `fetch` threw
 * @returns Code (when present) and a clean message
 *
 * @example
 * ```typescript
 * describeFetchFailure(err); // { code: 'UND_ERR_CONNECT_TIMEOUT', message: 'Connect Timeout Error' }
 * ```
 */
export function describeFetchFailure(error: unknown): FetchFailureInfo {
	const chain = causeChain(error);
	let code: string | undefined;
	let message = '';
	for (const link of chain) {
		if (typeof link.code === 'string' && link.code) code = link.code;
		if (typeof link.message === 'string' && link.message) message = link.message;
	}
	if (!message && typeof error === 'string') message = error;
	const clean = message.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>').slice(0, NETWORK_STATUS_CONSTANTS.FETCH_FAILURE_MESSAGE_MAX);
	return { ...(code ? { code } : {}), message: clean };
}

/**
 * Whether an error is a fetch that failed before getting any answer, the kind
 * that a dead pooled connection produces. An HTTP status never counts, and
 * neither does a lost network (those codes have their own breaker).
 *
 * @param error - Whatever was thrown
 * @returns True for a transport-level fetch failure
 */
export function isFetchTransportFailure(error: unknown): boolean {
	const chain = causeChain(error);
	if (chain.length === 0) return false;
	const info = describeFetchFailure(error);
	if (info.code) {
		// ERR_HTTP2_*: the pool keeps handing out an HTTP/2 session that is
		// already destroyed (ERR_HTTP2_INVALID_SESSION, 2026-12-01, mac-mini:
		// every Cloud call failed until a restart).
		if (info.code.startsWith('UND_ERR_') || info.code.startsWith('ERR_HTTP2_')) return true;
		return (NETWORK_STATUS_CONSTANTS.FETCH_TRANSPORT_ERROR_CODES as readonly string[]).includes(info.code);
	}
	return typeof chain[0].message === 'string' && chain[0].message === 'fetch failed';
}

/**
 * Replace the global fetch dispatcher with a fresh one of the same class and
 * close the old one (it finishes its open requests first).
 *
 * @param holder - Object holding the dispatcher slot (`globalThis`; a stand-in in tests)
 * @returns True when a new dispatcher was installed; false when there was none to rebuild
 */
export function resetFetchDispatcher(holder: Record<symbol, unknown> = globalThis as unknown as Record<symbol, unknown>): boolean {
	const slot = holder[GLOBAL_DISPATCHER_SLOT_V2] ? GLOBAL_DISPATCHER_SLOT_V2 : GLOBAL_DISPATCHER_SLOT;
	const current = holder[slot] as (DispatcherLike & { constructor?: new () => DispatcherLike }) | undefined;
	if (!current || typeof current.constructor !== 'function') return false;
	let fresh: DispatcherLike;
	try {
		fresh = new current.constructor();
	} catch {
		return false;
	}
	holder[slot] = fresh;
	try {
		void Promise.resolve(current.close?.()).catch(() => undefined);
	} catch {
		// The old pool is already replaced; closing it is best effort.
	}
	return true;
}
