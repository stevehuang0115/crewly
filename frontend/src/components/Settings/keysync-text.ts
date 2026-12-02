/**
 * Plain-words text for the key sync card: error mapping and fingerprint
 * comparison. Raw codes stay in the API and the log.
 *
 * @module components/Settings/keysync-text
 */

/**
 * Turn the service's `lastError` (`<step>: <status> <code>` or a message)
 * into a sentence an owner can act on.
 *
 * @param raw - The raw last error
 * @returns Plain words, never a code
 */
export function plainError(raw: string): string {
  if (/\b429\b|too_many|rate/i.test(raw)) return 'Crewly Cloud asked us to slow down; retrying.';
  if (/key_mismatch|recipient_key/i.test(raw)) return "This machine's key sync identity changed. Turn off and on again.";
  if (/\b(5\d\d)\b|ENOTFOUND|ECONN|ETIMEDOUT|network|fetch failed|timeout/i.test(raw)) return 'Could not reach Crewly Cloud, will retry.';
  return 'Key sync hit an error. Details are in the Crewly log.';
}

/**
 * Whether the typed text is the expected fingerprint (case, spaces and dashes ignored).
 *
 * @param typed - What the owner typed
 * @param expected - The pending machine's fingerprint
 * @returns True when they are the same 16 characters
 */
export function fingerprintMatches(typed: string, expected: string): boolean {
  const norm = (s: string): string => s.replace(/[\s-]/g, '').toUpperCase();
  return norm(expected).length > 0 && norm(typed) === norm(expected);
}
