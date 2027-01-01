/**
 * Tests for the TUI input guard, on real TUI captures.
 *
 * Fixtures under `__fixtures__/tui/` are the raw byte streams recorded from
 * Claude Code 2.1.288 and Codex 0.160.0 running in a PTY (100x30) and fed
 * through headless xterm — the same way the backend captures agent
 * sessions. Replaying a stream into a fresh PtyTerminalBuffer reproduces
 * the frame exactly, faint styling included. (Paths in the banners were
 * anonymised.)
 *
 * Claude Code's prompt suggestion could not be made to appear live (it is
 * server-gated); it is rendered with the same faint style as the
 * `Try "…"` placeholder, which the real frames cover. The synthetic test at
 * the end uses that style.
 */

import * as fs from 'fs';
import * as path from 'path';
import { PtyTerminalBuffer } from './pty/pty-terminal-buffer.js';
import {
	classifyTuiInput,
	findTuiInputBox,
	isPasteMarker,
	pasteShowsAs,
	boxHoldsOnlyOwnPastes,
	attributeOwnPastes,
	partsShowPaste,
	pasteShowsAsSplit,
	splitBoxParts,
	boxIsOnlyMarkersAndPiecesOf,
	classifyWithOwnPastes,
	isInputBoxRule,
	screenShowsTurnInProgress,
	readTurnSignals,
	TuiInputGuardError,
	type TuiInputView,
} from './tui-input-guard.js';

const FIXTURES = path.join(__dirname, '__fixtures__', 'tui');

/**
 * Replay a recorded TUI stream into a headless terminal and read the view.
 *
 * @param runtime - Fixture folder (runtime and version)
 * @param name - Frame name
 * @returns The faint-free view with cursor row
 */
async function frame(runtime: string, name: string): Promise<TuiInputView> {
	const buffer = new PtyTerminalBuffer(100, 30);
	buffer.write(fs.readFileSync(path.join(FIXTURES, runtime, `${name}.ansi`), 'utf8'));
	await buffer.flush();
	const view = buffer.getInputView();
	buffer.dispose();
	return view;
}
const cc = (name: string): Promise<TuiInputView> => frame('claude-code-2.1.288', name);
const cx = (name: string): Promise<TuiInputView> => frame('codex-0.160.0', name);
const gm = (name: string): Promise<TuiInputView> => frame('gemini-0.40.1', name);
const cc9 = (name: string): Promise<TuiInputView> => frame('claude-code-2.1.289', name);

const OURS = '[CHAT:c1] reminder: the owner is waiting';
const TASK = '## Task\n\nPlease reply.\n> ok go\nthanks';

describe('tui-input-guard', () => {
	describe('Claude Code 2.1.288 (real captures)', () => {
		it('reads the box between the rules, with the ❯ + U+00A0 prompt', async () => {
			const box = findTuiInputBox(await cc('typed-single'));
			expect(box).toEqual({ layout: 'claude-code', lines: ['hello world probe'] });
		});

		it('an empty box with the faint `Try "…"` placeholder reads empty', async () => {
			expect(classifyTuiInput(await cc('empty-placeholder'), OURS, 'before-write')).toMatchObject({ state: 'empty', layout: 'claude-code' });
		});

		it('an accepted suggestion (solid text) is foreign before we type, and never ours', async () => {
			const view = await cc('accepted-suggestion');
			expect(classifyTuiInput(view, OURS, 'before-write')).toMatchObject({ state: 'foreign', text: '按这个草稿回吧' });
			expect(classifyTuiInput(view, OURS, 'after-paste').state).toBe('foreign');
		});

		it('before typing, an exact copy of this message (an earlier attempt) is ours; anything else is not', async () => {
			expect(classifyTuiInput(await cc('typed-single'), 'hello world probe', 'before-write').state).toBe('ours');
			expect(classifyTuiInput(await cc('typed-single'), 'hello world', 'before-write').state).toBe('foreign');
		});

		it('the incident frame — accepted suggestion with our message after it — is foreign (no Enter)', async () => {
			const reading = classifyTuiInput(await cc('accepted-suggestion-plus-ours'), OURS, 'after-paste');
			expect(reading).toMatchObject({ state: 'foreign', text: `按这个草稿回吧${OURS}` });
		});

		it('our own text after a turn is ours; the transcript echo of an earlier prompt is not the box', async () => {
			const view = await cc('after-turn-ours-in-box');
			expect(classifyTuiInput(view, OURS, 'after-paste').state).toBe('ours');
			const echoed = 'I am drafting a reply to a LinkedIn comment. Answer only: Draft ready - should I post it?';
			expect(classifyTuiInput(view, echoed, 'recovery').state).toBe('foreign');
			// The empty box under the same transcript reads empty, not "our text is stuck".
			expect(classifyTuiInput(await cc('after-turn-empty-box'), echoed, 'recovery').state).toBe('empty');
		});

		it('collapsed pastes ("[Pasted text #1 +4 lines]", "[Pasted text #2]") are ours after our paste', async () => {
			expect(classifyTuiInput(await cc('pasted-5-lines-marker'), TASK, 'after-paste').state).toBe('ours');
			expect(classifyTuiInput(await cc('pasted-long-marker'), 'LONG START …', 'after-paste').state).toBe('ours');
			// …but not as a leftover before we type, nor during recovery: a
			// marker proves nothing about whose paste it was.
			expect(classifyTuiInput(await cc('pasted-5-lines-marker'), TASK, 'before-write').state).toBe('foreign');
			expect(classifyTuiInput(await cc('pasted-5-lines-marker'), TASK, 'recovery').state).toBe('foreign');
		});

		it('short and quoted messages are ours ("> ok go", two lines, "## Task" with a blank line)', async () => {
			expect(classifyTuiInput(await cc('pasted-quote-line'), '> ok go', 'after-paste').state).toBe('ours');
			expect(classifyTuiInput(await cc('pasted-two-lines'), 'line one\nline two', 'after-paste').state).toBe('ours');
			expect(classifyTuiInput(await cc('pasted-heading-3-lines'), '## Task\n\nPlease reply.', 'after-paste').state).toBe('ours');
		});

		it('one Ctrl+U clears a single line, a mixed line and a paste marker', async () => {
			for (const name of ['after-ctrl-u', 'mixed-after-one-ctrl-u', 'marker-after-one-ctrl-u']) {
				expect(classifyTuiInput(await cc(name), OURS, 'before-write').state).toBe('empty');
			}
		});

		it('Ctrl+U + Backspace pairs clear one line each (3 lines: 3 pairs)', async () => {
			const msg = 'line one\nline two\nline three';
			expect(classifyTuiInput(await cc('pasted-three-lines'), msg, 'before-write')).toMatchObject({ state: 'ours', lineCount: 3 });
			expect(classifyTuiInput(await cc('three-pair-1'), msg, 'before-write').state).toBe('foreign');
			expect(classifyTuiInput(await cc('three-pair-3'), msg, 'before-write').state).toBe('empty');
		});
	});

	describe('Codex 0.160.0 (real captures)', () => {
		it('an empty composer with the faint placeholder reads empty', async () => {
			expect(classifyTuiInput(await cx('empty-placeholder'), OURS, 'before-write')).toMatchObject({ state: 'empty', layout: 'codex' });
			expect(classifyTuiInput(await cx('after-turn-empty'), OURS, 'before-write').state).toBe('empty');
		});

		it('reads the composer from the bottom-most › line to the cursor, blank lines included', async () => {
			const box = findTuiInputBox(await cx('pasted-5-lines'));
			expect(box).toEqual({ layout: 'codex', lines: ['## Task', '', 'Please reply.', '> ok go', 'thanks'] });
			expect(classifyTuiInput(await cx('pasted-5-lines'), TASK, 'after-paste')).toMatchObject({ state: 'ours', lineCount: 5 });
		});

		it('the history echo above the composer is not the box', async () => {
			expect(classifyTuiInput(await cx('after-turn-pasted-5-lines'), TASK, 'after-paste').state).toBe('ours');
			expect(classifyTuiInput(await cx('after-turn-pasted-5-lines'), 'Reply with only the word OK.', 'recovery').state).toBe('foreign');
		});

		it('short, quoted and long messages are ours', async () => {
			expect(classifyTuiInput(await cx('short-text'), 'ok go', 'after-paste').state).toBe('ours');
			expect(classifyTuiInput(await cx('pasted-quote-line'), '> ok go', 'after-paste').state).toBe('ours');
			const long = `LONG START ${Array.from({ length: 79 }, () => '0123456789').join(' ')} END`;
			expect(classifyTuiInput(await cx('pasted-long'), long, 'after-paste').state).toBe('ours');
			expect(classifyTuiInput(await cx('typed-single'), 'hello world probe', 'recovery').state).toBe('ours');
		});

		it('Ctrl+U + Backspace pairs clear one line each (5 lines: 5 pairs)', async () => {
			expect(classifyTuiInput(await cx('pair-1'), TASK, 'before-write').state).toBe('foreign');
			expect(classifyTuiInput(await cx('pair-4'), TASK, 'before-write').state).toBe('foreign');
			expect(classifyTuiInput(await cx('pair-5'), TASK, 'before-write').state).toBe('empty');
		});

		it('Ctrl+U clears about one line per two presses: four presses leave text, ten clear it', async () => {
			for (const name of ['ctrl-u-1', 'ctrl-u-2', 'ctrl-u-3', 'ctrl-u-4']) {
				expect(classifyTuiInput(await cx(name), TASK, 'before-write').state).toBe('foreign');
			}
			expect(classifyTuiInput(await cx('ctrl-u-10'), TASK, 'before-write').state).toBe('empty');
		});

		it('without the cursor inside the composer the box is not trusted (unknown)', async () => {
			const view = await cx('typed-single');
			expect(classifyTuiInput({ ...view, cursorRow: -1 }, 'hello world probe').state).toBe('unknown');
		});
	});

	describe('Gemini CLI 0.40.1 (real captures)', () => {
		it('reads the ▄▄▄ / > text / ▀▀▀ box; the solid "Type your message" hint reads empty', async () => {
			expect(classifyTuiInput(await gm('empty-placeholder'), OURS, 'before-write')).toMatchObject({ state: 'empty', layout: 'gemini', verified: true });
			expect(findTuiInputBox(await gm('typed-single'))).toEqual({ layout: 'gemini', lines: ['hello world probe'] });
			expect(classifyTuiInput(await gm('after-ctrl-u'), OURS, 'before-write').state).toBe('empty');
		});

		it('a multi-line "## Task" message with a blank line and a quoted line is ours', async () => {
			expect(classifyTuiInput(await gm('pasted-5-lines'), TASK, 'after-paste')).toMatchObject({ state: 'ours', lineCount: 5 });
		});

		it('Ctrl+U alone stalls on the first empty line; Ctrl+U + Backspace pairs clear a line each', async () => {
			expect(classifyTuiInput(await gm('ctrl-u-only-10-presses'), TASK, 'before-write').state).toBe('foreign');
			expect(classifyTuiInput(await gm('pair-1'), TASK, 'before-write').state).toBe('foreign');
			expect(classifyTuiInput(await gm('pair-4'), TASK, 'before-write').state).toBe('foreign');
			expect(classifyTuiInput(await gm('pair-5'), TASK, 'before-write').state).toBe('empty');
		});
	});

	describe('other layouts', () => {
		/**
		 * Render ANSI lines into a fresh terminal.
		 *
		 * @param lines - Lines (may contain ANSI)
		 * @returns The view
		 */
		async function render(lines: string[]): Promise<TuiInputView> {
			const buffer = new PtyTerminalBuffer(80, 24);
			buffer.write(lines.join('\r\n'));
			await buffer.flush();
			const view = buffer.getInputView();
			buffer.dispose();
			return view;
		}
		const RULE = '─'.repeat(70);

		it('synthetic: a faint Claude Code prompt suggestion with a fake cursor reads empty', async () => {
			const view = await render([RULE, '❯ \x1b[7m按\x1b[27m\x1b[2m这个草稿回吧\x1b[22m', RULE, '  ⏵⏵ auto mode on']);
			expect(classifyTuiInput(view, OURS, 'before-write')).toMatchObject({ state: 'empty', layout: 'claude-code' });
		});

		it('Claude Code top rule labelled with the session name still reads the box', async () => {
			const labelled = '─'.repeat(60) + ' crewly-orc ─';
			const empty = await render([labelled, '❯ ', RULE, '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents']);
			expect(classifyTuiInput(empty, OURS, 'before-write')).toMatchObject({ state: 'empty', layout: 'claude-code' });
			const ours = await render([labelled, '❯ hello orc', RULE, '  ⏵⏵ bypass permissions on']);
			expect(classifyTuiInput(ours, 'hello orc', 'after-paste')).toMatchObject({ state: 'ours', layout: 'claude-code' });
			const foreign = await render([labelled, '❯ owner typed this', RULE]);
			expect(classifyTuiInput(foreign, 'hello orc', 'before-write').state).toBe('foreign');
		});

		it('older Gemini ╭│╰ box (not verified live): our text ours, faint hint empty', async () => {
			const top = '╭' + '─'.repeat(60) + '╮';
			const bottom = '╰' + '─'.repeat(60) + '╯';
			const ours = await render([top, '│ > hello gemini agent'.padEnd(61) + '│', bottom]);
			expect(classifyTuiInput(ours, 'hello gemini agent', 'after-paste')).toMatchObject({ state: 'ours', layout: 'gemini-legacy', verified: false });
			const hint = await render([top, `│ > \x1b[2mType your message or @path/to/file\x1b[22m`.padEnd(70) + '│', bottom]);
			expect(classifyTuiInput(hint, 'x', 'before-write').state).toBe('empty');
		});

		it('Antigravity ruled box with a > prompt', async () => {
			const view = await render([RULE, '> Read the file at /x.md', RULE, '? for shortcuts']);
			expect(classifyTuiInput(view, 'Read the file at /x.md', 'after-paste')).toMatchObject({ state: 'ours', layout: 'antigravity' });
		});

		it('a plain shell screen has no input box (unknown)', async () => {
			expect(classifyTuiInput(await render(['Last login: today', 'user@host ~ % ']), 'claude --settings x').state).toBe('unknown');
		});
	});

	describe('helpers', () => {
		it('isPasteMarker accepts Claude Code and Codex markers only', () => {
			expect(isPasteMarker('[Pasted text #3 +12 lines]')).toBe(true);
			expect(isPasteMarker('[Pasted text #2]')).toBe(true);
			expect(isPasteMarker('[Pasted Content 1234 chars]')).toBe(true);
			expect(isPasteMarker('go ahead [Pasted text #3 +12 lines]')).toBe(false);
			expect(isPasteMarker('按这个草稿回吧')).toBe(false);
		});

		it('TuiInputGuardError carries the stage and reading', () => {
			const err = new TuiInputGuardError('before-submit', { state: 'foreign', text: 'x', lineCount: 1 });
			expect(err).toBeInstanceOf(Error);
			expect(err.stage).toBe('before-submit');
			expect(err.message).toContain('refusing to press Enter');
		});
	});
});

describe('Claude Code 2.1.289: broken UTF-8 in the box rules (2026-10-05, 324 held deliveries)', () => {
	// Real 2.1.289 frames (100x30, xterm-256color). The `garbled` ones replay
	// the same bytes with three `─` of each rule arriving as broken UTF-8
	// (U+FFFD cells), as on the owner's Mac; `idle-garbled-prompt` with the
	// `❯` broken.
	it('a clean 2.1.289 idle box reads empty', async () => {
		expect(classifyTuiInput(await cc9('idle-empty'), OURS, 'before-write')).toMatchObject({ state: 'empty', layout: 'claude-code' });
	});

	it('U+FFFD cells inside both rules: the empty box still reads empty', async () => {
		const view = await cc9('idle-garbled-rules');
		expect(view.lines.some((l) => l.includes('\ufffd'))).toBe(true);
		expect(classifyTuiInput(view, OURS, 'before-write')).toMatchObject({ state: 'empty', layout: 'claude-code' });
	});

	it('a broken `❯` glyph is still the Claude Code prompt', async () => {
		const view = await cc9('idle-garbled-prompt');
		expect(view.lines.some((l) => l.trim() === '\ufffd')).toBe(true);
		expect(classifyTuiInput(view, OURS, 'before-write')).toMatchObject({ state: 'empty', layout: 'claude-code' });
	});

	it('owner text in a box with garbled rules stays foreign; only an exact copy of our message is ours', async () => {
		for (const name of ['typed-owner-draft', 'typed-garbled-rules']) {
			const view = await cc9(name);
			expect(classifyTuiInput(view, OURS, 'before-write')).toMatchObject({ state: 'foreign', text: 'M1-MARK owner draft' });
			expect(classifyTuiInput(view, OURS, 'after-paste').state).toBe('foreign');
			expect(classifyTuiInput(view, 'M1-MARK owner draft', 'before-write').state).toBe('ours');
		}
	});

	it('the garbled frames are not busy once the turn is done', async () => {
		const view = await cc9('idle-garbled-rules');
		expect(screenShowsTurnInProgress(view.lines.join('\n'))).toBe(false);
		expect(readTurnSignals(view.lines.join('\n')).box).toBe(true);
	});
});

describe('isInputBoxRule: damaged rules (Claude Code 2.1.289 live screens)', () => {
	const F = '\ufffd';
	it('accepts a few U+FFFD cells in a bare or labelled rule', () => {
		expect(isInputBoxRule(`${'─'.repeat(24)}${F}${F}${F}${'─'.repeat(36)} ce-vera-d8f94e9c ─`)).toBe(true);
		expect(isInputBoxRule(`${'─'.repeat(62)}${F}${F}${F}${'─'.repeat(17)}`)).toBe(true);
		expect(isInputBoxRule(`${'─'.repeat(7)}${F}${F}${'─'.repeat(70)}`)).toBe(true);
	});

	it('accepts a labelled rule with a short stale prefix over its left end', () => {
		expect(isInputBoxRule(`     (ct${'─'.repeat(49)} flopost-pia-50c4c954 ─`)).toBe(true);
	});

	it('still rejects text, too much garbage, a long prefix, or a short unlabelled tail', () => {
		expect(isInputBoxRule(F.repeat(12))).toBe(false);
		expect(isInputBoxRule(`${'─'.repeat(20)}${F.repeat(7)}${'─'.repeat(20)}`)).toBe(false);
		expect(isInputBoxRule(`${'─'.repeat(5)}${F}${F}${F}${'─'.repeat(3)}`)).toBe(false);
		expect(isInputBoxRule(`this line is plain transcript text ${'─'.repeat(50)} label ─`)).toBe(false);
		expect(isInputBoxRule(`(ct${'─'.repeat(20)} label ─`)).toBe(false);
		expect(isInputBoxRule(`(ct${'─'.repeat(60)}`)).toBe(false);
		expect(isInputBoxRule('❯ M1-MARK owner draft')).toBe(false);
	});
});

describe('2026-10-05 edu-game-milo: our paste shown as one marker + the rest as text (Claude Code 2.1.289)', () => {
	// Screen from the owner's screenshot (21:23Z), replayed as a 2.1.289 frame.
	// Another agent's message to Milo, pasted by the harness while Milo was
	// busy; Claude Code rendered it minutes later: the first piece (3 line
	// breaks) collapsed into a marker, the rest shown as text.
	const HEAD = '[Message from Ava, edu-game team]\nTo: Milo\nRe: AZ thread status\n';
	const TAIL = 'Steve asked for status in AZ thread 46e7c121-…. Live v32 rename and Averie +1 are done. School scene flow, … tagged you in the thread. Please confirm ownership of app/data work and tell me when to prepare the art.\n[TRACE:tr-20261005-cedcc82b]';
	const MILO = HEAD + TAIL;
	const OTHER = 'An unrelated message the harness pasted earlier';

	it('the box reads as one marker followed by the visible tail', async () => {
		for (const name of ['milo-marker-plus-tail', 'milo-marker-plus-tail-feedback-draft']) {
			const reading = classifyTuiInput(await cc9(name), '', 'recovery');
			expect(reading).toMatchObject({ state: 'foreign', layout: 'claude-code' });
			expect(reading.text.startsWith('[Pasted text #3 +3 lines]Steve asked for status')).toBe(true);
			expect(reading.text.trim().endsWith('[TRACE:tr-20261005-cedcc82b]')).toBe(true);
		}
	});

	it('with that paste in the ledger (no outside input since) it is ours, with or without the feedback-draft panel', async () => {
		for (const name of ['milo-marker-plus-tail', 'milo-marker-plus-tail-feedback-draft']) {
			expect(classifyWithOwnPastes(await cc9(name), 'next message', 'before-write', [OTHER, MILO]))
				.toMatchObject({ state: 'ours', ownPasteMarker: true, ownPasteMessages: [MILO] });
		}
	});

	it('the feedback-draft panel and footer are not a turn in progress', async () => {
		const view = await cc9('milo-marker-plus-tail-feedback-draft');
		expect(screenShowsTurnInProgress(view.lines.join('\n'))).toBe(false);
	});

	it('never ours without that paste on record, or when the pieces do not add up to it', async () => {
		const view = await cc9('milo-marker-plus-tail');
		// No paste of ours (the owner pasted / typed it): foreign.
		expect(classifyWithOwnPastes(view, 'next message', 'before-write', []).state).toBe('foreign');
		expect(classifyWithOwnPastes(view, 'next message', 'before-write', [OTHER]).state).toBe('foreign');
		// The visible text must END our paste: owner text typed after it is not ours.
		expect(partsShowPaste(splitBoxParts('[Pasted text #3 +3 lines]' + TAIL + ' and one more thing'), MILO)).toBe(false);
		// The marker must cover the head: a head with far more line breaks does not fit "+3 lines".
		const longHead = 'h1\nh2\nh3\nh4\nh5\nh6\nh7\nh8\n' + TAIL;
		expect(partsShowPaste(splitBoxParts('[Pasted text #3 +3 lines]' + TAIL), longHead)).toBe(false);
		// The tail must be the end of the same paste, in order.
		expect(partsShowPaste(splitBoxParts('[Pasted text #3 +3 lines]' + TAIL), TAIL + '\n' + HEAD)).toBe(false);
	});
});

describe('pasteShowsAs (a late-rendered paste of ours)', () => {
	const FIVE = 'a\nb\nc\nd\ne';
	it('matches the message itself and markers of its shape', () => {
		expect(pasteShowsAs('a b c d e', FIVE)).toBe(true);
		expect(pasteShowsAs('[Pasted text #4 +4 lines]', FIVE)).toBe(true);
		expect(pasteShowsAs('[Pasted text #2]', 'one long line')).toBe(true);
		expect(pasteShowsAs(`[Pasted Content ${FIVE.length} chars]`, FIVE)).toBe(true);
	});
	it('rejects other shapes, two pastes, and anything else', () => {
		expect(pasteShowsAs('[Pasted text #4 +5 lines]', FIVE)).toBe(false);
		expect(pasteShowsAs('[Pasted text #2]', FIVE)).toBe(false);
		expect(pasteShowsAs('[Pasted Content 999 chars]', FIVE)).toBe(false);
		expect(pasteShowsAs('[Pasted text #4 +4 lines][Pasted text #5 +4 lines]', FIVE)).toBe(false);
		expect(pasteShowsAs('按这个草稿回吧', FIVE)).toBe(false);
		expect(pasteShowsAs('', FIVE)).toBe(false);
	});
});

describe('screenShowsTurnInProgress (real Claude Code 2.1.288 captures, labelled top rule)', () => {
	const text = async (name: string) => (await cc(name)).lines.join('\n');
	it('a busy agent: the spinner line above the box, even with the bar hidden by a paste hint', async () => {
		expect(await text('busy-labelled-empty')).not.toMatch(/esc to interrupt/);
		expect(screenShowsTurnInProgress(await text('busy-labelled-empty'))).toBe(true);
		expect(screenShowsTurnInProgress(await text('busy-labelled-pasted-marker'))).toBe(true);
		expect(screenShowsTurnInProgress('  ⏵⏵ auto mode on · 1 shell · esc to interrupt')).toBe(true);
		// A Stop hook still running after the reply ("✽ Nucleating… (running Stop hook · 17s)").
		expect(screenShowsTurnInProgress(await text('after-turn-empty-box'))).toBe(true);
	});
	it('a resting agent: no spinner line, a finished turn line, or none at all', async () => {
		expect(screenShowsTurnInProgress(await text('labelled-rule-empty'))).toBe(false);
		expect(screenShowsTurnInProgress(await text('labelled-rule-pasted-marker'))).toBe(false);
		const done = ['✻ Worked for 17s · done 9:29 AM', '', '─'.repeat(60) + ' crewly-orc ─', '❯ ', '─'.repeat(80)].join('\n');
		expect(screenShowsTurnInProgress(done)).toBe(false);
		// An ellipsis in the transcript far above the box does not count.
		const old = ['✻ Ideating…', 'reply text', 'more', 'more', 'more', '', '─'.repeat(80), '❯ ', '─'.repeat(80)].join('\n');
		expect(screenShowsTurnInProgress(old)).toBe(false);
	});
});

describe('isInputBoxRule', () => {
	it('accepts bare and labelled rules, nothing else', () => {
		expect(isInputBoxRule('─'.repeat(80))).toBe(true);
		expect(isInputBoxRule(`${'─'.repeat(63)} crewly-marketing-ella-e6a6b8ea ─`)).toBe(true);
		expect(isInputBoxRule(`${'─'.repeat(84)} fixture-agent ─`)).toBe(true);
		expect(isInputBoxRule('─'.repeat(5))).toBe(false);
		expect(isInputBoxRule('─'.repeat(20), 30)).toBe(false);
		expect(isInputBoxRule(`${'─'.repeat(20)} two words here and more ─ x ─`)).toBe(false);
		expect(isInputBoxRule('❯ hello')).toBe(false);
	});

	it("accepts the long title of a copied or branched session in the top rule (live, 2027-01-01)", () => {
		// Claude Code, after "Copy to <account> and continue": the title is the start of the first message.
		expect(isInputBoxRule(`${'─'.repeat(48)} Begin your work now. Follow the step-by-step instructions in your agent definition EXACTLY — start w (Branch) ─`)).toBe(true);
		expect(isInputBoxRule(`${'─'.repeat(48)} [CREWLY-DISPATCH] WorkItem b3c1d6b7-3f40-40b6-9802-d2263d928b6b:verify:b3c1d6b7-3f40-40b6-9802-d2263 (Branch) ─`)).toBe(true);
	});

	it('does not take long prose for a rule: it needs a run of rule before the label and rule after it', () => {
		const prose = 'Begin your work now. Follow the step-by-step instructions in your agent definition EXACTLY and report back';
		expect(isInputBoxRule(`${'─'.repeat(48)} ${prose}`)).toBe(false);
		expect(isInputBoxRule(`${'─'.repeat(4)} ${prose} ─`)).toBe(false);
		expect(isInputBoxRule(`${prose} ${'─'.repeat(48)}`)).toBe(false);
		expect(isInputBoxRule(`${'─'.repeat(48)} ${'x'.repeat(401)} ─`)).toBe(false);
	});
});

describe('readTurnSignals: only where the runtime paints them, never the transcript', () => {
	const R = '─'.repeat(80);
	const box = (above: string[], footer: string) => [...above, '', `${'─'.repeat(64)} crewly-ella ─`, '❯ ', R, footer].join('\n');
	it('an idle box under a transcript quoting "esc to interrupt" and "Word…" is not a turn', () => {
		for (const last of ['⏺ Understood…', '❯ Thanks…', '  ⎿  Waiting…', '⏺ Press esc to interrupt to stop it.', '✻ Worked for 17s · done']) {
			const screen = box(['⏺ The busy bar says esc to interrupt.', last], '  ⏵⏵ bypass permissions on (shift+tab to cycle)');
			expect([last, screenShowsTurnInProgress(screen)]).toEqual([last, false]);
		}
	});
	it('the busy bar in the footer, or the spinner directly above the box, is a turn', () => {
		expect(readTurnSignals(box(['⏺ ok'], '  ⏵⏵ bypass permissions on · esc to interrupt'))).toMatchObject({ box: true, busyBar: true, spinner: null });
		expect(readTurnSignals(box(['⏺ ok', '✳ Flambéing… (3s · ↓ 110 tokens)'], '  paste again to expand'))).toMatchObject({ busyBar: false, spinner: '✳ Flambéing… (3s · ↓ 110 tokens)' });
		expect(readTurnSignals(box(['✳ Flambéing…'], ''))).toMatchObject({ spinner: '✳ Flambéing…' });
	});
	it('a spinner-shaped line that is not the one directly above the box does not count', () => {
		expect(screenShowsTurnInProgress(box(['✳ Flambéing…', '⏺ done'], ''))).toBe(false);
	});
	it('without a box (Codex) only the bottom rows count', () => {
		const codex = ['• Working (4s • esc to interrupt)', '', '› ', '', '  ? for shortcuts'].join('\n');
		expect(screenShowsTurnInProgress(codex)).toBe(true);
		const old = ['• Working (4s • esc to interrupt)', ...Array.from({ length: 8 }, (_, i) => `reply line ${i}`), '› ', '  ? for shortcuts'].join('\n');
		expect(screenShowsTurnInProgress(old)).toBe(false);
	});
});

describe('boxHoldsOnlyOwnPastes (1.20.207 Ella: two pastes run together)', () => {
	const A = 'A1\nA2\nA3\nA4\nA5\nA6';
	const B = 'B1\nB2\nB3\nB4\nB5\nB6';
	it('markers and texts of our pastes, alone or run together, in order', () => {
		expect(boxHoldsOnlyOwnPastes('[Pasted text #2 +5 lines][Pasted text #3 +5 lines]', [A, B])).toEqual([A, B]);
		expect(boxHoldsOnlyOwnPastes('[Pasted text #4 +5 lines]', [A])).toEqual([A]);
		expect(boxHoldsOnlyOwnPastes('short one[Pasted text #3 +5 lines]', ['short one', B])).toEqual(['short one', B]);
		expect(boxHoldsOnlyOwnPastes('first msgsecond msg', ['first msg', 'second msg'])).toEqual(['first msg', 'second msg']);
		expect(boxHoldsOnlyOwnPastes('[Pasted text #3 +5 lines]', [A, B])).toEqual([A]);
	});
	it('a shown marker counts by its exact counter, even when no paste since matches', () => {
		expect(boxHoldsOnlyOwnPastes('[Pasted text #2 +5 lines]', [], [{ marker: '[Pasted text #2 +5 lines]', message: A }])).toEqual([A]);
		expect(boxHoldsOnlyOwnPastes('[Pasted text #5 +5 lines]', [], [{ marker: '[Pasted text #2 +5 lines]', message: A }])).toBeNull();
	});
	it('anything else in the box, too many markers, or a wrong shape is not ours', () => {
		expect(boxHoldsOnlyOwnPastes('[Pasted text #2 +5 lines][Pasted text #3 +5 lines]', [A])).toBeNull();
		expect(boxHoldsOnlyOwnPastes('[Pasted text #2 +5 lines] and a typed note', [A])).toBeNull();
		expect(boxHoldsOnlyOwnPastes('[Pasted text #2 +9 lines]', [A])).toBeNull();
		expect(boxHoldsOnlyOwnPastes('按这个草稿回吧', [A])).toBeNull();
		expect(boxHoldsOnlyOwnPastes('', [A])).toBeNull();
		// The shown marker's paste cannot also stand for a second marker.
		expect(boxHoldsOnlyOwnPastes('[Pasted text #2 +5 lines][Pasted text #3 +5 lines]', [A], [{ marker: '[Pasted text #2 +5 lines]', message: A }])).toBeNull();
	});
});

describe('attributeOwnPastes: an uncertain match is flagged', () => {
	const X = 'X1\nX2\nX3\nX4\nX5';
	const Y = 'Y1\nY2\nY3\nY4\nY5';
	it('one marker, two unseen pastes of different messages with its shape: ambiguous', () => {
		expect(attributeOwnPastes('[Pasted text #2 +4 lines]', [X, Y])).toEqual({ messages: [X], ambiguous: true });
	});
	it('certain when only one candidate has the shape, when both are the same message, or when the marker was seen', () => {
		expect(attributeOwnPastes('[Pasted text #2 +4 lines]', [X, 'one line'])).toEqual({ messages: [X], ambiguous: false });
		expect(attributeOwnPastes('[Pasted text #2 +4 lines]', [X, X])).toEqual({ messages: [X], ambiguous: false });
		expect(attributeOwnPastes('[Pasted text #2 +4 lines][Pasted text #3 +4 lines]', [X, Y])).toEqual({ messages: [X, Y], ambiguous: false });
		expect(attributeOwnPastes('[Pasted text #2 +4 lines]', [X, Y], [{ marker: '[Pasted text #2 +4 lines]', message: Y }])).toEqual({ messages: [Y], ambiguous: false });
		expect(attributeOwnPastes('X1 X2 X3 X4 X5', [X, Y])).toEqual({ messages: [X], ambiguous: false });
	});
});

describe('crewly#1028: one paste of ours shown as several markers (Claude Code 2.1.288/289)', () => {
	// A 15-line brief: 14 line breaks. Claude Code showed it as
	// "[Pasted text #3 +7 lines][Pasted text #4 +6 lines]" on ce-vera.
	const BRIEF = Array.from({ length: 15 }, (_, i) => `brief line ${i + 1}`).join('\n');
	const FIVE = 'F1\nF2\nF3\nF4\nF5';
	const INCIDENT = '[Pasted text #3 +7 lines][Pasted text #4 +6 lines]';

	it('the incident frame (two markers on one line, labelled rule) reads as that box text, idle and mid-turn', async () => {
		for (const name of ['split-paste-two-markers', 'busy-split-paste-two-markers']) {
			const view = await cc(name);
			const reading = classifyTuiInput(view, '', 'recovery');
			expect(reading).toMatchObject({ state: 'foreign', layout: 'claude-code' });
			expect(reading.text.replace(/\s+/g, '')).toBe(name.startsWith('busy') ? '[Pastedtext#4+7lines][Pastedtext#5+6lines]' : INCIDENT.replace(/\s+/g, ''));
		}
	});

	it('with our brief on record (no outside input since) the incident frame is ours — idle and mid-turn', async () => {
		for (const name of ['split-paste-two-markers', 'busy-split-paste-two-markers']) {
			expect(classifyWithOwnPastes(await cc(name), '', 'recovery', [BRIEF])).toMatchObject({ state: 'ours', ownPasteMarker: true, ownPasteMessages: [BRIEF], ownPasteAmbiguous: false });
		}
	});

	it('the same frame with no paste of ours on record (the owner pasted) is never ours', async () => {
		const view = await cc('split-paste-two-markers');
		expect(classifyWithOwnPastes(view, BRIEF, 'before-write', []).state).toBe('foreign');
		expect(classifyWithOwnPastes(view, '', 'recovery', [FIVE]).state).toBe('foreign');
	});

	it('right after our own paste of the brief, the split markers are ours (Enter goes in)', async () => {
		expect(classifyTuiInput(await cc('split-paste-two-markers'), BRIEF, 'after-paste').state).toBe('ours');
		// …but not for a message they do not add up to, and never before typing or in recovery.
		expect(classifyTuiInput(await cc('split-paste-two-markers'), FIVE, 'after-paste').state).toBe('foreign');
		expect(classifyTuiInput(await cc('split-paste-two-markers'), BRIEF, 'before-write').state).toBe('foreign');
		expect(classifyTuiInput(await cc('split-paste-two-markers'), BRIEF, 'recovery').state).toBe('foreign');
	});

	it('pasteShowsAsSplit: line counts must add up, short by at most one break per piece', () => {
		expect(pasteShowsAsSplit(INCIDENT, BRIEF)).toBe(true); // 7 + 6 = 13 of 14 (one break on the boundary)
		expect(pasteShowsAsSplit('[Pasted text #3 +7 lines][Pasted text #4 +7 lines]', BRIEF)).toBe(true); // split mid-line
		expect(pasteShowsAsSplit('[Pasted text #3 +4 lines][Pasted text #4 +4 lines][Pasted text #5 +4 lines]', BRIEF)).toBe(true); // 12 + 2 boundaries
		expect(pasteShowsAsSplit('[Pasted text #3 +9 lines][Pasted text #4 +6 lines]', BRIEF)).toBe(false); // more than it has
		expect(pasteShowsAsSplit('[Pasted text #3 +3 lines][Pasted text #4 +3 lines]', BRIEF)).toBe(false); // far fewer
		expect(pasteShowsAsSplit('[Pasted text #3 +14 lines]', BRIEF)).toBe(false); // one marker is not a split (pasteShowsAs covers it)
		expect(pasteShowsAsSplit('[Pasted Content 300 chars][Pasted Content 200 chars]', BRIEF)).toBe(false); // Codex never splits
	});

	it('pasteShowsAsSplit: a short visible prefix / suffix of our text is part of the paste; other text is not', () => {
		const msg = ['Heading', ...Array.from({ length: 12 }, (_, i) => `body ${i}`), 'tail'].join('\n'); // 13 breaks
		expect(pasteShowsAsSplit('Heading [Pasted text #2 +11 lines] tail', msg)).toBe(true);
		expect(pasteShowsAsSplit('Heading [Pasted text #2 +12 lines]', msg)).toBe(true);
		expect(pasteShowsAsSplit('[Pasted text #2 +12 lines] tail', msg)).toBe(true);
		expect(pasteShowsAsSplit('[Pasted text #2 +5 lines] body 6 [Pasted text #3 +6 lines]', msg)).toBe(true);
		// Typed text that is not ours, before or after.
		expect(pasteShowsAsSplit('ok go [Pasted text #2 +12 lines]', msg)).toBe(false);
		expect(pasteShowsAsSplit('Heading [Pasted text #2 +12 lines] and send it', msg)).toBe(false);
		// A piece of ours, but out of order.
		expect(pasteShowsAsSplit('tail [Pasted text #2 +12 lines]', msg)).toBe(false);
	});

	it('partsShowPaste needs at least two parts and one marker', () => {
		expect(partsShowPaste(splitBoxParts('[Pasted text #1 +4 lines]'), FIVE)).toBe(false);
		expect(partsShowPaste(splitBoxParts('F1 F2'), FIVE)).toBe(false);
		expect(splitBoxParts(INCIDENT)).toEqual([
			{ marker: true, text: '[Pasted text #3 +7 lines]' },
			{ marker: true, text: '[Pasted text #4 +6 lines]' },
		]);
	});

	it('attributeOwnPastes: one split paste, a split paste after a whole one, two pastes vs one split (backtracks)', () => {
		expect(attributeOwnPastes(INCIDENT, [BRIEF])).toEqual({ messages: [BRIEF], ambiguous: false });
		expect(attributeOwnPastes(`[Pasted text #2 +4 lines]${INCIDENT}`, [FIVE, BRIEF])).toEqual({ messages: [FIVE, BRIEF], ambiguous: false });
		// Two 5-line markers: two pastes of FIVE-shape, or the second marker
		// starts a split of TEN — the first reading that accounts for all wins.
		const TEN = Array.from({ length: 11 }, (_, i) => `t${i}`).join('\n'); // 10 breaks
		expect(attributeOwnPastes('[Pasted text #2 +4 lines][Pasted text #3 +5 lines][Pasted text #4 +5 lines]', [FIVE, TEN])).toEqual({ messages: [FIVE, TEN], ambiguous: false });
		// A first marker that fits FIVE on its own but leaves the second
		// unaccounted for is read again as the start of TEN, split.
		expect(attributeOwnPastes('[Pasted text #2 +5 lines][Pasted text #3 +5 lines]', ['A1\nA2\nA3\nA4\nA5\nA6', TEN])).toEqual({ messages: [TEN], ambiguous: false });
		// Two different briefs of the same shape: ours, but which one is a guess.
		const OTHER = BRIEF.replace(/brief/g, 'other');
		expect(attributeOwnPastes(INCIDENT, [BRIEF, OTHER])).toEqual({ messages: [BRIEF], ambiguous: true });
		// Markers that add up to nothing on record, or extra typed text: not ours.
		expect(attributeOwnPastes(INCIDENT, [FIVE])).toBeNull();
		expect(attributeOwnPastes(`${INCIDENT} please`, [BRIEF])).toBeNull();
		expect(attributeOwnPastes(INCIDENT, [])).toBeNull();
	});

	it('boxIsOnlyMarkersAndPiecesOf: markers plus pieces of the message only', () => {
		expect(boxIsOnlyMarkersAndPiecesOf('[Pasted text #3 +2 lines][Pasted text #4 +2 lines]', BRIEF)).toBe(true);
		expect(boxIsOnlyMarkersAndPiecesOf('brief line 1 [Pasted text #4 +2 lines]', BRIEF)).toBe(true);
		expect(boxIsOnlyMarkersAndPiecesOf('按这个草稿回吧 [Pasted text #4 +2 lines]', BRIEF)).toBe(false);
		expect(boxIsOnlyMarkersAndPiecesOf('brief line 1', BRIEF)).toBe(false);
	});
});

describe('crewly#1113: an empty Claude Code box with footer variants below it reads empty', () => {
	async function render(lines: string[]): Promise<TuiInputView> {
		const buffer = new PtyTerminalBuffer(100, 30);
		buffer.write(lines.join('\r\n'));
		await buffer.flush();
		const view = buffer.getInputView();
		buffer.dispose();
		return view;
	}
	const RULE = '─'.repeat(90);
	const idle = (footer: string[]): string[] => ['✻ Crunched for 34s · done 9:51 AM', RULE, '❯ ', RULE, ...footer];
	const MODE = '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents';

	it.each([
		['plain footer', [MODE]],
		['paste again to expand', [MODE, '  paste again to expand']],
		['one shell', ['  ⏵⏵ bypass permissions on (shift+tab to cycle) · 1 shell · ↓ to manage']],
		['two shells', ['  ⏵⏵ bypass permissions on (shift+tab to cycle) · 2 shells · ↓ to manage']],
		['waiting for a background agent', ['  ✻ Waiting for 1 background agent to finish', MODE]],
		['background agent list under the box', [MODE, '  ⏺ main', '  ◯ general-purpose  Research the repo', '  ◯ general-purpose  Run the tests', '  ◯ general-purpose  Draft the PR', '  ◯ general-purpose  Check the logs', '  ◯ general-purpose  Review the diff', '  ◯ general-purpose  Summarise']],
	])('%s', async (_name, footer) => {
		const view = await render(idle(footer));
		expect(classifyTuiInput(view, OURS, 'before-write')).toMatchObject({ state: 'empty', layout: 'claude-code' });
	});
});

describe('Claude Code "[Image #N]" markers from a paste with image paths (2026-10-16, Sage)', () => {
	// A Slack message with 5 screenshots: Claude Code pulled each image path
	// out of the paste ("[Image #N]") and collapsed the rest.
	const shot = (n: number): string => `[Slack Image: /Users/me/.crewly/tmp/slack-images/F${n}-shot_${n}.png (1170x2532), image/png]`;
	const body = Array.from({ length: 35 }, (_, i) => `line ${i + 1} of the owner's request`).join('\n');
	const WITH_IMAGES = `${body}\n${[1, 2, 3, 4, 5].map(shot).join('\n')}`;
	const BOX = '[Image #1] [Image #2] [Image #3] [Image #4] [Image #5][Pasted text #6 +36 lines]';

	it('is our paste: image markers plus the collapsed rest', () => {
		expect(splitBoxParts(BOX).filter((p) => p.image)).toHaveLength(5);
		expect(partsShowPaste(splitBoxParts(BOX), WITH_IMAGES)).toBe(true);
		expect(pasteShowsAsSplit(BOX, WITH_IMAGES)).toBe(true);
		expect(attributeOwnPastes(BOX, [WITH_IMAGES])).toMatchObject({ messages: [WITH_IMAGES] });
	});

		it('is not ours when the message has fewer image paths than markers, or the text does not fit', () => {
		expect(partsShowPaste(splitBoxParts(BOX), body)).toBe(false);
		const twoImages = `${body}\n${shot(1)}\n${shot(2)}`;
		expect(partsShowPaste(splitBoxParts(BOX), twoImages)).toBe(false);
		const short = `just one line\n${[1, 2, 3, 4, 5].map(shot).join('\n')}`;
		expect(partsShowPaste(splitBoxParts(BOX), short)).toBe(false);
	});
});

describe('Antigravity CLI: scrolled input box (↑ N more lines) and busy turn signals', () => {
	async function render(lines: string[]): Promise<TuiInputView> {
		const buffer = new PtyTerminalBuffer(80, 24);
		buffer.write(lines.join('\r\n'));
		await buffer.flush();
		const view = buffer.getInputView();
		buffer.dispose();
		return view;
	}
	const RULE = '─'.repeat(70);
	const LONG_DISPATCH = [
		'[CREWLY-DISPATCH] WorkItem 4f15cf1d-1771-4978-b55e-bc9f843668af:verify queued for you.',
		'Agent status: [DONE] Agent crewly-product-team-sam-9487fefe:',
		'[TL_REPORT] Verification complete, all checks passed.',
		'Run poll-tasks to claim the next item.',
	].join('\n');

	it('strips leading `↑ N more lines` and trailing `↓ N more lines` so after-paste reads ours and counts hidden lines', async () => {
		const view = await render([
			RULE,
			'> ↑ 2 more lines',
			'  Agent status: [DONE] Agent crewly-product-team-sam-9487fefe:',
			'  [TL_REPORT] Verification complete, all checks passed.',
			'  ↓ 1 more line',
			RULE,
			'? for shortcuts',
		]);
		const reading = classifyTuiInput(view, LONG_DISPATCH, 'after-paste');
		expect(reading).toMatchObject({
			state: 'ours',
			layout: 'antigravity',
			scrolled: true,
			lineCount: 5, // 2 visible + 2 above + 1 below
		});
		expect(reading.text).not.toContain('more lines');
	});

	it('recovers a scrolled own paste in before-write/recovery when recorded in the ledger, but still refuses owner text', async () => {
		const view = await render([
			RULE,
			'> ↑ 2 more lines',
			'  Agent status: [DONE] Agent crewly-product-team-sam-9487fefe:',
			'  [TL_REPORT] Verification complete, all checks passed.',
			RULE,
			'? for shortcuts',
		]);
		// Without ledger history, before-write stays foreign (owner may have typed it).
		expect(classifyWithOwnPastes(view, LONG_DISPATCH, 'before-write', []).state).toBe('foreign');
		// With our paste on record and no outside input since, it is attributed as ours.
		expect(classifyWithOwnPastes(view, LONG_DISPATCH, 'before-write', [LONG_DISPATCH])).toMatchObject({
			state: 'ours',
			ownPasteMarker: true,
			ownPasteMessages: [LONG_DISPATCH],
			ownPasteAmbiguous: false,
		});
		// If someone appended extra text, it is NOT ours.
		const tampered = await render([
			RULE,
			'> ↑ 2 more lines',
			'  Agent status: [DONE] Agent crewly-product-team-sam-9487fefe:',
			'  owner added a note here',
			RULE,
			'? for shortcuts',
		]);
		expect(classifyWithOwnPastes(tampered, LONG_DISPATCH, 'before-write', [LONG_DISPATCH]).state).toBe('foreign');
	});

	it('never treats a box with only scroll indicators (no visible text) as empty', async () => {
		const view = await render([RULE, '> ↑ 3 more lines', RULE, '? for shortcuts']);
		expect(classifyTuiInput(view, LONG_DISPATCH, 'before-write').state).toBe('foreign');
	});

	it('detects Antigravity busy footer (`esc to cancel`) and braille spinner (including above `└ Tip:`)', () => {
		const busyWithTip = [
			'⣾  Running command...',
			'└ Tip: Use /feedback to share your experience with the team.',
			RULE,
			'>',
			RULE,
			'esc to cancel          accept-edits · Gemini 4 Neon · medium',
		].join('\n');
		expect(readTurnSignals(busyWithTip)).toEqual({
			box: true,
			busyBar: true,
			spinner: '⣾  Running command...',
		});
		expect(screenShowsTurnInProgress(busyWithTip)).toBe(true);

		const busySpinnerOnly = [
			'⣯  Generating...',
			RULE,
			'>',
			RULE,
			'accept-edits · Gemini 3.8 Flash · high',
		].join('\n');
		expect(readTurnSignals(busySpinnerOnly)).toEqual({
			box: true,
			busyBar: false,
			spinner: '⣯  Generating...',
		});
		expect(screenShowsTurnInProgress(busySpinnerOnly)).toBe(true);

		const idle = [
			'Finished the task.',
			RULE,
			'>',
			RULE,
			'? for shortcuts        accept-edits · Gemini 3.8 Flash · high',
		].join('\n');
		expect(readTurnSignals(idle)).toEqual({
			box: true,
			busyBar: false,
			spinner: null,
		});
		expect(screenShowsTurnInProgress(idle)).toBe(false);
	});
});
