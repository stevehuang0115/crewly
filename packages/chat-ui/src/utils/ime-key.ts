/**
 * Whether a key belongs to an input method (Chinese, Japanese, Korean) and
 * not to the page.
 *
 * While a word is being composed, Enter picks it, the arrows move through the
 * candidates and Escape drops them. A field that acts on those keys sends a
 * half-written message. Chrome marks such a key `isComposing`; Safari ends the
 * composition before it reports the Enter that ended it, so there only the key
 * code (229, "handled by the input method") tells.
 *
 * @module utils/ime-key
 */

/** The key code browsers give a key the input method took. */
const TAKEN_BY_IME = 229;

/** The part of a key event that is read: React's or the browser's own. */
export interface KeyLike {
  keyCode?: number;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}

/**
 * Tells a key the input method took from one meant for the page.
 *
 * @param e - The keydown event
 * @returns True when the page must not act on it
 *
 * @example
 * if (isImeKey(e)) return;
 * if (e.key === 'Enter') send();
 */
export function isImeKey(e: KeyLike): boolean {
  return Boolean(e.isComposing || e.nativeEvent?.isComposing) || (e.nativeEvent?.keyCode ?? e.keyCode) === TAKEN_BY_IME;
}
