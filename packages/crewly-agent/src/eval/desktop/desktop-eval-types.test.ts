import { describe, it, expect } from 'vitest';
import { DriverUnavailableError } from './desktop-eval-types.js';

describe('DriverUnavailableError', () => {
  it('is an Error with a stable name so the runner can tell it from a task failure', () => {
    const e = new DriverUnavailableError('screen locked');
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('DriverUnavailableError');
    expect(e.message).toBe('screen locked');
  });
});
