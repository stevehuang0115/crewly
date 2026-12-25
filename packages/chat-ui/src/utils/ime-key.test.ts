import { describe, expect, it } from 'vitest';
import { isImeKey } from './ime-key';

describe('isImeKey', () => {
  it('knows the keys an input method took, the Chrome way and the Safari way', () => {
    expect(isImeKey({ nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(true);
    expect(isImeKey({ nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
    expect(isImeKey({ isComposing: true })).toBe(true);
    expect(isImeKey({ keyCode: 229 })).toBe(true);
  });
  it('leaves a plain key to the page', () => {
    expect(isImeKey({ nativeEvent: { isComposing: false, keyCode: 13 }, keyCode: 13 })).toBe(false);
    expect(isImeKey({})).toBe(false);
  });
});
