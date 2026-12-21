import { spawnSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * Tests for the Claude Code status line script. Each test runs the real script
 * with a status JSON on stdin.
 */
const SCRIPT = join(__dirname, 'claude-statusline.cjs');

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'limits-sl-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(input: string, env: NodeJS.ProcessEnv = {}, out = join(dir, 's.json')) {
	const r = spawnSync('node', [SCRIPT, out], { env: { ...process.env, CLAUDE_CONFIG_DIR: '', ...env }, input, encoding: 'utf-8' });
	return { status: r.status, stdout: r.stdout, file: existsSync(out) ? (JSON.parse(readFileSync(out, 'utf8')) as Record<string, unknown>) : null };
}

const status = (rate_limits: unknown) =>
	JSON.stringify({ cwd: '/secret/project', transcript_path: '/secret/t.jsonl', model: { id: 'm' }, rate_limits });

describe('claude-statusline', () => {
	it('keeps the two windows and which login the session runs on, and nothing else', () => {
		const r = run(status({ five_hour: { used_percentage: 82.4, resets_at: 1800000000 }, seven_day: { used_percentage: 41, resets_at: 1800500000 } }), {
			CLAUDE_CONFIG_DIR: '/home/.crewly/claude-accounts/work',
		});
		expect(r.status).toBe(0);
		expect(r.stdout).toBe('');
		expect(r.file).toEqual({
			at: expect.any(Number),
			configDir: '/home/.crewly/claude-accounts/work',
			fiveHour: { usedPercent: 82.4, resetsAt: 1800000000 },
			sevenDay: { usedPercent: 41, resetsAt: 1800500000 },
		});
		expect(JSON.stringify(r.file)).not.toContain('secret');
	});

	it('keeps one window when the other is absent', () => {
		const r = run(status({ seven_day: { used_percentage: 5, resets_at: 1800500000 } }));
		expect(r.file).toMatchObject({ configDir: '', sevenDay: { usedPercent: 5, resetsAt: 1800500000 } });
		expect(r.file).not.toHaveProperty('fiveHour');
	});

	it('writes nothing without figures, so the last reading stays', () => {
		expect(run(status(undefined)).file).toBeNull();
		expect(run(status({ five_hour: { used_percentage: 'lots', resets_at: 1 } })).file).toBeNull();
		expect(run(status({ five_hour: { used_percentage: 140, resets_at: 1800000000 } })).file).toBeNull();
		expect(run('not json').file).toBeNull();
		expect(run('not json').status).toBe(0);
	});

	it('exits 0 when the file cannot be written', () => {
		const r = run(status({ five_hour: { used_percentage: 1, resets_at: 1800000000 } }), {}, join(dir, 'missing', 'dir', 's.json'));
		expect(r.status).toBe(0);
	});
});
