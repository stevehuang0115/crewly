import { fingerprintToolCall, isPlainObject, reduceToolInput, singleQuestionOf } from './permission-input.js';

const question = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
	question: 'Which database?',
	header: 'DB',
	options: [{ label: 'Postgres', description: 'the usual' }, { label: 'SQLite' }],
	...over,
});

describe('reduceToolInput', () => {
	it('keeps only the command of a Bash call, cut to 2000 characters', () => {
		const out = reduceToolInput('Bash', { command: 'x'.repeat(3000), description: 'secret plan', timeout: 5 });
		expect(Object.keys(out)).toEqual(['command']);
		expect(out.command).toHaveLength(2000);
	});

	it('keeps only the path of a file tool', () => {
		expect(reduceToolInput('Write', { file_path: '/a/b.txt', content: 'SECRET' })).toEqual({ file_path: '/a/b.txt' });
		expect(reduceToolInput('Edit', { file_path: '/a/b.txt', old_string: 'SECRET', new_string: 'SECRET2' })).toEqual({ file_path: '/a/b.txt' });
		expect(reduceToolInput('NotebookEdit', { notebook_path: '/a/n.ipynb', new_source: 'SECRET' })).toEqual({ file_path: '/a/n.ipynb' });
		expect(reduceToolInput('Write', { content: 'SECRET' })).toEqual({});
	});

	it('keeps the text of a question and drops everything else', () => {
		const out = reduceToolInput('AskUserQuestion', { questions: [question({ extra: 'SECRET', question: 'q'.repeat(500) }), 'junk', { options: [] }], answers: { a: 'b' } });
		expect(Object.keys(out)).toEqual(['questions']);
		const qs = out.questions as Array<Record<string, unknown>>;
		expect(qs).toHaveLength(1);
		expect(qs[0].question).toHaveLength(300);
		expect(qs[0].options).toEqual([{ label: 'Postgres', description: 'the usual' }, { label: 'SQLite' }]);
		expect(JSON.stringify(out)).not.toContain('SECRET');
	});

	it('keeps nothing of any other tool', () => {
		expect(reduceToolInput('WebFetch', { url: 'https://x/?token=SECRET' })).toEqual({});
		expect(reduceToolInput('mcp__a__b', { body: 'SECRET' })).toEqual({});
	});
});

describe('fingerprintToolCall', () => {
	it('is the same for the same call whatever the key order', () => {
		expect(fingerprintToolCall('X', { a: 1, b: { c: [1, 2], d: 2 } })).toBe(fingerprintToolCall('X', { b: { d: 2, c: [1, 2] }, a: 1 }));
		expect(fingerprintToolCall('Bash', { command: 'git push' })).toMatch(/^[0-9a-f]{64}$/);
	});

	it('differs by tool and by input', () => {
		const base = fingerprintToolCall('Bash', { command: 'git push' });
		expect(fingerprintToolCall('Bash', { command: 'git push -f' })).not.toBe(base);
		expect(fingerprintToolCall('Write', { command: 'git push' })).not.toBe(base);
	});
});

describe('singleQuestionOf', () => {
	it('returns one single-select question', () => {
		expect(singleQuestionOf({ questions: [question()] })).toEqual({
			question: 'Which database?',
			options: [{ label: 'Postgres', description: 'the usual' }, { label: 'SQLite' }],
		});
	});

	it('refuses the shapes a card cannot carry', () => {
		expect(singleQuestionOf({})).toBeNull();
		expect(singleQuestionOf({ questions: [] })).toBeNull();
		expect(singleQuestionOf({ questions: [question(), question({ question: 'And the cache?' })] })).toBeNull();
		expect(singleQuestionOf({ questions: [question({ multiSelect: true })] })).toBeNull();
		expect(singleQuestionOf({ questions: [question({ options: [{ label: 'Only' }] })] })).toBeNull();
		expect(singleQuestionOf({ questions: [question({ options: ['a', 'b', 'c', 'd', 'e', 'f'].map((label) => ({ label })) })] })).toBeNull();
		expect(singleQuestionOf({ questions: [question({ options: [{ label: 'Same' }, { label: 'Same' }] })] })).toBeNull();
		expect(singleQuestionOf({ questions: [question(), 'junk'] })).toBeNull();
	});
});

describe('isPlainObject', () => {
	it('accepts only plain objects', () => {
		expect(isPlainObject({})).toBe(true);
		expect(isPlainObject([])).toBe(false);
		expect(isPlainObject(null)).toBe(false);
		expect(isPlainObject('x')).toBe(false);
	});
});
