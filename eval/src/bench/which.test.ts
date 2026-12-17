import { describe, expect, it } from 'vitest';
import { which } from './which.js';

describe('which', () => {
  it('returns an absolute path', async () => {
    expect(await which('sh')).toMatch(/^\/.*\/sh$/);
  });

  it('rejects a command that is not there', async () => {
    await expect(which('no-such-command-for-sure')).rejects.toThrow();
  });
});
