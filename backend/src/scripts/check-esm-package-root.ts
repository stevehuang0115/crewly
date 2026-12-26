/**
 * Runs the COMPILED backend as ESM and checks the code that has to find the
 * Crewly package root (CREW-1977). Jest runs as CommonJS, where `__dirname`
 * exists, so it cannot see a bare `__dirname` that throws in production.
 *
 * Run after `npm run build:backend`: `npm run check:esm`.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

/** One behaviour checked under ESM. */
export interface EsmCase {
  name: string;
  run: () => Promise<boolean> | boolean;
}

/**
 * Run every case and report it.
 *
 * @param cases - Cases to run
 * @param log - Where the report goes
 * @returns Exit code: 0 only when at least one case ran and all passed
 */
export async function runCases(cases: EsmCase[], log: (line: string) => void): Promise<number> {
  let failed = 0;
  for (const c of cases) {
    let ok = false;
    let why = '';
    try {
      ok = await c.run();
    } catch (error) {
      why = `: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
    }
    if (!ok) failed++;
    log(`${ok ? 'PASS' : 'FAIL'} ${c.name}${why}`);
  }
  log(`${cases.length} case(s) examined, ${failed} failed`);
  return cases.length > 0 && failed === 0 ? 0 : 1;
}

/**
 * The cases. Modules are imported inside each case so one that fails to load
 * is reported as that case's failure.
 *
 * @param work - Scratch folder
 * @returns The cases
 */
export function esmCases(work: string): EsmCase[] {
  return [
    {
      name: 'this runs as ESM (no __dirname)',
      run: () => typeof __dirname === 'undefined',
    },
    {
      name: 'shippedSkillExistsInPackage is true for a shipped skill',
      run: async () => (await import('../services/crewly-plugin/plugin-installer.service.js')).shippedSkillExistsInPackage('report-status'),
    },
    {
      name: 'shippedSkillExistsInPackage is false for a made-up skill',
      run: async () => !(await import('../services/crewly-plugin/plugin-installer.service.js')).shippedSkillExistsInPackage('no-such-skill-crew1977'),
    },
    {
      name: 'an agent can offer its own plugin',
      run: async () => {
        const dir = path.join(work, 'plugin');
        mkdirSync(path.join(dir, 'ui'), { recursive: true });
        writeFileSync(path.join(dir, 'ui/index.html'), '<h1>check</h1>');
        writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({
          schemaVersion: 1, license: 'MIT', category: 'tools', tags: [], crewly: { minVersion: '1.0.0' }, id: 'esm-check', name: 'ESM check', version: '1.0.0', author: 'check',
          description: 'ESM check', platforms: ['darwin', 'linux', 'win32'], skills: [],
          permissions: { ui: { appData: ['check'] } }, ui: { entry: 'ui/index.html', title: 'Check', placement: ['portal'] },
        }));
        const result = (await import('../services/crewly-plugin/own-plugins.service.js')).addOwnPlugin(dir);
        if (!result.ok) throw new Error(result.reason);
        return true;
      },
    },
    {
      name: 'ensureCommonLibs finds the package from another working directory',
      run: async () => {
        await (await import('../services/marketplace/marketplace-installer.service.js')).ensureCommonLibs();
        return existsSync(path.join(work, '.crewly', 'marketplace', 'skills', '_common', 'lib.sh'));
      },
    },
  ];
}

/* c8 ignore start -- process wiring, exercised by `npm run check:esm` */
if (process.argv[1]?.endsWith('check-esm-package-root.js')) {
  const work = mkdtempSync(path.join(tmpdir(), 'crewly-esm-check-'));
  // Scratch home, and a working directory outside the package, as in a real install.
  process.env.HOME = work;
  process.env.CREWLY_HOME = path.join(work, '.crewly');
  process.chdir(work);
  void runCases(esmCases(work), (line) => process.stdout.write(`${line}\n`)).then((code) => {
    process.chdir(tmpdir());
    rmSync(work, { recursive: true, force: true });
    process.exit(code);
  });
}
/* c8 ignore stop */
