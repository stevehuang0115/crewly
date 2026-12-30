/**
 * Carrying a session name in an HTTP header.
 *
 * Session names may hold letters of any script, but Node's HTTP clients refuse
 * header characters above U+00FF. Same `pct:` form as the backend's
 * `utils/session-header.utils.ts`, which decodes it.
 */

/**
 * The header value for a session name.
 *
 * @param session - Session name
 * @returns The name unchanged when it is printable ASCII, else `pct:` + percent-encoding
 */
export function encodeSessionHeader(session: string): string {
  return /^[\x20-\x7e]*$/.test(session) ? session : `pct:${encodeURIComponent(session)}`;
}
