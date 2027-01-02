import { runCases } from './check-esm-package-root.js';

describe('check-esm-package-root', () => {
  const quiet = (): void => undefined;

  it('fails when nothing was examined', async () => {
    expect(await runCases([], quiet)).toBe(1);
  });

  it('passes only when every case passes, and counts them', async () => {
    const lines: string[] = [];
    expect(await runCases([{ name: 'a', run: () => true }], (l) => lines.push(l))).toBe(0);
    expect(lines).toContain('1 case(s) examined, 0 failed');
    expect(await runCases([{ name: 'b', run: () => { throw new Error('x'); } }], quiet)).toBe(1);
  });
});
