import { inspect } from 'util';
import { SecretString } from './secret-string.js';

describe('SecretString', () => {
  const s = new SecretString('PLACEHOLDER-value-1');

  it('reveals the value only through reveal()', () => {
    expect(s.reveal()).toBe('PLACEHOLDER-value-1');
  });

  it('masks string conversion, JSON, template literals, inspect and console formatting', () => {
    for (const out of [String(s), `${s}`, JSON.stringify({ k: s }), inspect(s), inspect({ k: s }), JSON.stringify(s)]) {
      expect(out).not.toContain('PLACEHOLDER');
    }
    expect(JSON.stringify({ k: s })).toBe('{"k":"***"}');
  });

  it('negative control: the real value does show up through reveal()', () => {
    expect(`${s.reveal()}`).toContain('PLACEHOLDER');
  });
});
