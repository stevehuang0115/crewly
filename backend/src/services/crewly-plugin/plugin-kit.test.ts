/* The plugin kit as a screen uses it. The checks live in plugin-kit.check.cjs and run in their own process. */
import { execFileSync } from 'child_process';
import path from 'path';

describe('the plugin kit', () => {
	it('draws from plain data, shows text as text, and keeps what the owner typed across a redraw', () => {
		const out = execFileSync(process.execPath, [path.join(__dirname, 'plugin-kit.check.cjs')], { encoding: 'utf8', timeout: 30_000 });
		expect(out).toContain('kit ok');
	});
});
