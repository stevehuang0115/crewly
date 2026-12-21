import { spawnSync } from 'child_process';
import { join } from 'path';

/**
 * Tests for the skill-text guard hook. Each test runs the real script with a
 * PreToolUse payload on stdin. Exit: 0 allowed, 2 blocked.
 */
const HOOK = join(__dirname, 'guard.mjs');
const SKILL = 'bash /usr/lib/node_modules/crewly/config/skills/agent/core/reply-channel/execute.sh --channel abc';

const REPLY = 'CREWLY_SESSION_NAME=crewly-marketing-dana bash /usr/lib/node_modules/crewly/config/skills/agent/core/reply/execute.sh --work-item w1';
const CREDENTIAL_HOOK = join(__dirname, '..', 'credential-guard', 'guard.sh');

function run(command: unknown, tool = 'Bash', raw?: string) {
	const r = spawnSync('node', [HOOK], {
		input: raw ?? JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command }, cwd: '/tmp' }),
		encoding: 'utf-8',
	});
	return { status: r.status, stderr: r.stderr };
}

describe('blocked: the shell would delete part of the text', () => {
	it('blocks the 2026-12-20 incident command and says how to send it', () => {
		const r = run(`cd /tmp; CREWLY_SESSION_NAME=innovation-team-nora ${SKILL} --thread t1 --content "看了。结论：这条对我们的 $1,000 目标参考价值有限。\n\nEtsy 的 $14 报税表格"`);
		expect(r.status).toBe(2);
		expect(r.stderr).toContain('BLOCKED before anything was sent');
		expect(r.stderr).toContain('"$1,000 目');
		expect(r.stderr).toContain('"$14 报税表格');
		expect(r.stderr).toContain("<<'EOF'");
	});

	it('blocks the 2026-12-20 backtick command and says what backticks do', () => {
		const r = run(`${REPLY} "给 3 个候选：\n   - A：\`一人带 AI 团队 [N] 个月，每天看早报从 [A] 缩到 [B]\`\n   - B：\`每天花在派活的时间从 [A] 缩到 [B]\`"`);
		expect(r.status).toBe(2);
		expect(r.stderr).toContain('Backticks: "`一人带 AI 团队');
		expect(r.stderr).toContain('runs the text between backticks as a command');
		expect(r.stderr).not.toContain('Dollar amounts');
	});

	const blocked: Array<[string, string]> = [
		['unquoted text', `${SKILL} --content costs $5 a month`],
		['a here-document whose delimiter is not quoted', `${SKILL} <<EOF\nThe plan is $20 a month\nEOF`],
		['a here-document piped in', `cat <<EOF | ${SKILL}\nThe plan is $20 a month\nEOF`],
		['a relative skill path', 'bash config/skills/agent/core/reply/execute.sh "It is $3"'],
		['an installed marketplace skill', 'bash ~/.crewly/marketplace/skills/slack-post/execute.sh --text "It is $3"'],
		['backticks in unquoted text', `${SKILL} --content run \`npm test\` first`],
		['backticks in a here-document whose delimiter is not quoted', `${SKILL} <<EOF\nrun \`npm test\` first\nEOF`],
		['a backtick in a command with a shell function', `send() { ${SKILL} --content "$1"; }; send "use \`x\`"`],
		['text after an escaped quote', `${SKILL} --content "she said \\"ok\\" and paid $9"`],
	];
	it.each(blocked)('blocks %s', (_name, command) => {
		expect(run(command).status).toBe(2);
	});
});

describe('allowed', () => {
	const allowed: Array<[string, string]> = [
		['single quotes', `${SKILL} --content 'our $1,000 goal'`],
		['an escaped dollar sign', `${SKILL} --content "our \\$1,000 goal"`],
		['a quoted here-document', `${SKILL} <<'EOF'\nour $1,000 goal and the $14 sheet\nEOF`],
		['a quoted here-document piped in', `cat <<'EOF' | ${SKILL}\nour $1,000 goal\nEOF`],
		['a double-quoted delimiter', `${SKILL} <<"EOF"\nour $1,000 goal\nEOF`],
		['text after a quoted here-document is still read', `${SKILL} <<'EOF'\nour $1,000 goal\nEOF\necho done`],
		['backticks in single quotes', `${SKILL} --content 'run \`npm test\` first'`],
		['escaped backticks', `${SKILL} --content "run \\\`npm test\\\` first"`],
		['backticks in a quoted here-document', `${SKILL} <<'EOF'\nrun \`npm test\` first, it costs $5\nEOF`],
		['a command substitution written as $( )', `${SKILL} --content "$(cat /tmp/reply.md)"`],
		['backticks in a command that is not a skill', 'echo "run `date` now"'],
		['no dollar sign', `${SKILL} --content "the goal is 1,000 dollars"`],
		['a named variable', `${SKILL} --content "$MESSAGE" --thread "\${THREAD}"`],
		['a dollar sign before a letter or at the end', `${SKILL} --content "paid in US$ and A$b"`],
		['a command that is not a skill', 'echo "it costs $5" && awk "{print $1}" file'],
		['a skill named in a search, not run', 'grep -rn "$1" config/skills/agent/core/reply/SKILL.md'],
		['a shell function', `send() { ${SKILL} --content "$1"; }; send hello`],
		['a script passed to -c', `bash -c '${SKILL} --content "$1"' _ hello`],
		['set --', `set -- hello; ${SKILL} --content "$1"`],
	];
	it.each(allowed)('allows %s', (_name, command) => {
		const r = run(command);
		expect(r.stderr).toBe('');
		expect(r.status).toBe(0);
	});

	it('allows other tools, a missing command and input it cannot parse', () => {
		expect(run(`${SKILL} --content "$1"`, 'Read').status).toBe(0);
		expect(run(undefined).status).toBe(0);
		expect(run('', 'Bash', 'not json').status).toBe(0);
	});
});

describe('the text really is changed by the shell in the blocked forms', () => {
	it('bash drops $1, $14 and backtick text inside double quotes and keeps them in a quoted here-document', () => {
		const lost = spawnSync('bash', ['-c', 'printf %s "our $1,000 goal and the $14 sheet"'], { encoding: 'utf-8' });
		expect(lost.stdout).toBe('our ,000 goal and the 4 sheet');
		const gone = spawnSync('bash', ['-c', 'printf %s "A：`一人带团队 2>/dev/null`"'], { encoding: 'utf-8' });
		expect(gone.stdout).toBe('A：');
		const kept = spawnSync('bash', ['-c', "cat <<'EOF'\nour $1,000 goal, the $14 sheet and `code`\nEOF"], { encoding: 'utf-8' });
		expect(kept.stdout.trim()).toBe('our $1,000 goal, the $14 sheet and `code`');
	});
});

describe('other runtimes', () => {
	const agy = (CommandLine: string) => JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine, Cwd: '/tmp' } } });

	it('answers Antigravity with a deny object on stdout, and nothing for an allowed call', () => {
		const denied = spawnSync('node', [HOOK, 'antigravity'], { input: agy(`${REPLY} "A：\`候选一\`"`), encoding: 'utf-8' });
		expect(denied.status).toBe(0);
		expect(JSON.parse(denied.stdout)).toMatchObject({ decision: 'deny' });
		expect(JSON.parse(denied.stdout).reason).toContain('Backticks');
		const allowed = spawnSync('node', [HOOK, 'antigravity'], { input: agy(`${REPLY} 'A：\`候选一\`'`), encoding: 'utf-8' });
		expect(allowed.status).toBe(0);
		expect(allowed.stdout).toBe('');
	});

	it('is reached through the credential guard hook for Antigravity, Codex and Gemini, not for Claude', () => {
		const env = { PATH: process.env.PATH, HOME: '/tmp', CREWLY_SESSION_NAME: 'crewly-marketing-dana' };
		const viaHook = (format: string, input: string, extra: Record<string, string> = {}) =>
			spawnSync('bash', [CREDENTIAL_HOOK, format, '/nonexistent/paths'], { input, encoding: 'utf-8', env: { ...env, ...extra } });
		const bad = `${REPLY} "our $1,000 goal"`;
		const good = `${REPLY} 'our $1,000 goal'`;

		const agyDenied = viaHook('antigravity', agy(bad));
		expect(agyDenied.status).toBe(0);
		expect(JSON.parse(agyDenied.stdout).decision).toBe('deny');
		expect(viaHook('antigravity', agy(good)).stdout).toBe('');

		for (const format of ['codex', 'gemini']) {
			const tool = format === 'gemini' ? 'run_shell_command' : 'Bash';
			const denied = viaHook(format, JSON.stringify({ tool_name: tool, tool_input: { command: bad } }));
			expect(denied.status).toBe(2);
			expect(denied.stderr).toContain('BLOCKED before anything was sent');
			expect(viaHook(format, JSON.stringify({ tool_name: tool, tool_input: { command: good } })).status).not.toBe(2);
		}

		expect(viaHook('claude', JSON.stringify({ tool_name: 'Bash', tool_input: { command: bad } })).status).not.toBe(2);
		expect(viaHook('codex', JSON.stringify({ tool_name: 'Bash', tool_input: { command: bad } }), { CREWLY_SKILL_TEXT_GUARD: '0' }).status).not.toBe(2);
	});
});
