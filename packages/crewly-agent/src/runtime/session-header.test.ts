import { describe, it, expect } from 'vitest';
import { encodeSessionHeader } from './session-header.js';

describe('encodeSessionHeader', () => {
  it('leaves an ASCII name unchanged', () => {
    expect(encodeSessionHeader('crewly-orc')).toBe('crewly-orc');
  });

  it('percent-encodes a non-Latin name into a value fetch accepts', () => {
    const value = encodeSessionHeader('王律师增长团队-lead-4c55a743');
    expect(value).toBe(`pct:${encodeURIComponent('王律师增长团队-lead-4c55a743')}`);
    expect(new Headers({ 'X-Agent-Session': value }).get('X-Agent-Session')).toBe(value);
  });
});
