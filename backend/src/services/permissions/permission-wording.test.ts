import { describeToolCall, oneLine, parseMcpToolName, permissionQuestion } from './permission-wording.js';

describe('describeToolCall', () => {
	it('names well-known commands in plain words', () => {
		expect(describeToolCall('Bash', { command: 'git push origin feat/x' })).toEqual({ what: 'push code', detail: 'git push origin feat/x' });
		expect(describeToolCall('Bash', { command: 'gh pr merge 12 --squash' }).what).toBe('merge a pull request');
		expect(describeToolCall('Bash', { command: 'npm publish --access public' }).what).toBe('publish a package');
		expect(describeToolCall('Bash', { command: 'rm -rf build' }).what).toBe('delete files');
		expect(describeToolCall('Bash', { command: 'rm -fr build' }).what).toBe('delete files');
		expect(describeToolCall('Bash', { command: 'sudo rm -rf /opt/x' }).what).toBe('run a command as administrator');
	});

	it('falls back to "run a command" for anything else', () => {
		expect(describeToolCall('Bash', { command: 'kubectl apply -f x.yaml' })).toEqual({ what: 'run a command', detail: 'kubectl apply -f x.yaml' });
		expect(describeToolCall('Bash', { command: 'git pushx' }).what).toBe('run a command');
		expect(describeToolCall('Bash', { command: 'rm notes.txt' }).what).toBe('run a command');
	});

	it('puts the command on one line and cuts it to 300 characters', () => {
		const { detail } = describeToolCall('Bash', { command: `echo a\n  && echo ${'b'.repeat(400)}` });
		expect(detail).not.toContain('\n');
		expect(detail.startsWith('echo a && echo b')).toBe(true);
		expect(detail).toHaveLength(300);
		expect(detail.endsWith('…')).toBe(true);
	});

	it('shows only the path of a file change, never its contents', () => {
		const secret = 'API_KEY=sk-live-123';
		for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
			const w = describeToolCall(tool, { file_path: '/etc/hosts', content: secret, old_string: secret, new_string: secret });
			expect(w).toEqual({ what: 'change a file', detail: '/etc/hosts' });
			expect(JSON.stringify(w)).not.toContain('sk-live');
		}
		expect(describeToolCall('Read', { file_path: '/etc/hosts' })).toEqual({ what: 'read a file', detail: '/etc/hosts' });
	});

	it('names an MCP tool and its server', () => {
		expect(describeToolCall('mcp__github__create_issue', { title: 'secret' })).toEqual({ what: 'use the tool create_issue from github', detail: '' });
		expect(parseMcpToolName('mcp__my_server__do__thing')).toEqual({ server: 'my_server', tool: 'do__thing' });
		expect(parseMcpToolName('Bash')).toBeNull();
	});

	it('names any other tool by its name', () => {
		expect(describeToolCall('WebFetch', { url: 'https://example.com/?token=abc' })).toEqual({ what: 'use WebFetch', detail: '' });
	});

	it('survives a missing or non-string input', () => {
		expect(describeToolCall('Bash', {})).toEqual({ what: 'run a command', detail: '' });
		expect(describeToolCall('Write', { file_path: 42 })).toEqual({ what: 'change a file', detail: '' });
		expect(oneLine(undefined)).toBe('');
	});
});

describe('permissionQuestion', () => {
	it('builds the card sentence', () => {
		expect(permissionQuestion('Vera', { what: 'push code', detail: 'git push' })).toBe('Vera wants to push code: git push');
		expect(permissionQuestion('Vera', { what: 'use WebFetch', detail: '' })).toBe('Vera wants to use WebFetch.');
	});
});
