/**
 * Freeze the "current" developer and team-lead instructions for the eval.
 *
 * Runs the backend's real PromptAssemblyService over `config/` with a
 * synthetic team, an empty HOME and an empty project, adds neutral placeholder
 * text for the memory, goal and team-norm sections a live agent also gets (see
 * `src/bench/live-padding.ts`), then swaps every machine path for a placeholder
 * the eval fills in per run. Nothing from a real `~/.crewly` can reach the
 * output.
 *
 * Usage (from the repository root, after `npm ci`):
 *   npx tsx eval/scripts/generate-instructions.ts
 *
 * @module eval/scripts/generate-instructions
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { padToLive } from '../src/bench/live-padding.js';

/** Placeholders written into the frozen files; the executor resolves them. */
const PLACEHOLDERS = { root: '{{CREWLY_ROOT}}', project: '{{PROJECT_DIR}}', home: '{{HOME_DIR}}' } as const;

/** The two roles the experiment covers. */
const ROLES = [
  { file: 'developer.md', role: 'developer', name: 'eval-dev', orgRole: 'executor', canDelegate: false },
  { file: 'team-leader.md', role: 'team-leader', name: 'eval-lead', orgRole: 'team-lead', canDelegate: true },
] as const;

/**
 * Assemble and write both instruction files plus a manifest naming the commit.
 *
 * @throws if `config/` or `backend/src` differ from HEAD (the commit recorded
 *   in the manifest would be wrong), or a real home path survives the swap.
 */
async function main(): Promise<void> {
  const root = process.cwd();
  const dirty = execFileSync('git', ['status', '--porcelain', '--', 'config', 'backend/src'], { cwd: root }).toString().trim();
  if (dirty) throw new Error(`config/ or backend/src differ from HEAD:\n${dirty}`);
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim();

  const realHome = os.homedir();
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eval-gen-home-')));
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eval-gen-project-')));
  process.env.HOME = home;
  delete process.env.CREWLY_HOME;

  const { PromptAssemblyService } = await import('../../backend/src/services/ai/prompt-modules/prompt-assembly.service.js');
  const outDir = path.join(root, 'eval', 'instructions');
  const manifest: Record<string, unknown> = { commit, generator: 'eval/scripts/generate-instructions.ts' };

  for (const r of ROLES) {
    const { prompt, report } = await new PromptAssemblyService().assemble({
      sessionName: r.name,
      memberId: `${r.name}-id`,
      role: r.role,
      teamId: 'eval-team',
      projectPath: project,
      runtimeType: 'claude-code',
      canDelegate: r.canDelegate,
      subordinates: r.canDelegate
        ? [{ name: 'eval-worker', sessionName: 'eval-worker', role: 'developer', memberId: 'eval-worker-id' }]
        : undefined,
      agentSkillsPath: path.join(root, 'config', 'skills', 'agent'),
      tlSkillsPath: path.join(root, 'config', 'skills', 'team-leader'),
      projectRoot: root,
      orgRole: r.orgRole,
      autonomyLevel: 'directed',
    });
    const text = padToLive(prompt, r.role)
      .split(root).join(PLACEHOLDERS.root)
      .split(project).join(PLACEHOLDERS.project)
      .split(home).join(PLACEHOLDERS.home)
      // The repo is public: instruction text names a role, not a person.
      .replace(/\bSteve\b/g, 'the owner');
    if (text.includes(realHome)) throw new Error(`${r.file}: a real home path survived`);
    fs.writeFileSync(path.join(outDir, r.file), `${text}\n`);
    manifest[r.file] = { modules: report.moduleBreakdown.map((m) => m.name), bytes: Buffer.byteLength(`${text}\n`) };
  }
  fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}

main().then(() => process.exit(0), (err) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
