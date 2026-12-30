/**
 * Carrying a session name in an HTTP header.
 *
 * Session names may hold letters of any script, but header values may not:
 * Node's HTTP clients refuse characters above U+00FF, and Node's server reads
 * header bytes as latin1, so the raw UTF-8 bytes curl sends arrive garbled.
 * Backend callers send {@link encodeSessionHeader}; the server restores the
 * name with {@link sessionHeaderMiddleware} before anything reads it.
 *
 * @module utils/session-header
 */

import type { NextFunction, Request, Response } from 'express';
import { validateSessionName } from './security.js';

/** Marks a percent-encoded value. A session name cannot contain ':'. */
export const SESSION_HEADER_PCT_PREFIX = 'pct:';

/** Request headers that carry the calling agent's session name. */
const SESSION_HEADERS = ['x-agent-session', 'x-crewly-agent-session'] as const;

/**
 * The header value for a session name.
 *
 * @param session - Session name
 * @returns The name unchanged when it is printable ASCII, else `pct:` + percent-encoding
 */
export function encodeSessionHeader(session: string): string {
	return /^[\x20-\x7e]*$/.test(session) ? session : SESSION_HEADER_PCT_PREFIX + encodeURIComponent(session);
}

/**
 * The session name a received header value stands for. Accepts the `pct:` form
 * and raw UTF-8 bytes (read by Node as latin1). A value that does not decode to
 * a valid session name is returned unchanged, so decoding cannot smuggle in
 * control characters.
 *
 * @param value - Header value as Node delivered it
 * @returns The session name, or the value unchanged
 */
export function decodeSessionHeader(value: string): string {
	let decoded = value;
	if (value.startsWith(SESSION_HEADER_PCT_PREFIX)) {
		try {
			decoded = decodeURIComponent(value.slice(SESSION_HEADER_PCT_PREFIX.length));
		} catch {
			return value;
		}
	} else if (/[\x80-\xff]/.test(value)) {
		decoded = Buffer.from(value, 'latin1').toString('utf8');
	}
	return decoded !== value && validateSessionName(decoded).isValid ? decoded : value;
}

/**
 * Express middleware: rewrites the agent session headers to the real name.
 * Mount it before anything that reads them.
 *
 * @param req - Request whose headers are rewritten in place
 * @param _res - Unused
 * @param next - Next middleware
 */
export function sessionHeaderMiddleware(req: Request, _res: Response, next: NextFunction): void {
	for (const header of SESSION_HEADERS) {
		const value = req.headers[header];
		if (typeof value === 'string') {
			req.headers[header] = decodeSessionHeader(value);
		}
	}
	next();
}
