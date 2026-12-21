#!/usr/bin/env node
// Crewly skill-text guard — a pre-tool hook that stops an agent sending text
// the shell would silently change.
//
// Incidents (2026-12-20), both replies to the owner:
//   reply-channel/execute.sh --content "... 我们的 $1,000 目标 ... Etsy 的 $14 报税表格 ..."
//     Inside double quotes the shell reads `$1` and `$14` as positional
//     parameters, which are empty: the owner received ",000 目标".
//   reply/execute.sh "... - A：`一人带 AI 团队 [N] 个月 ...`"
//     Inside double quotes the shell runs the text between backticks as a
//     command and puts its (empty) output there: the owner received "A：".
//
// Usage (PreToolUse JSON on stdin):
//   node guard.mjs [claude|codex|gemini|antigravity]
// Claude Code: wired by the backend in the session settings. The other
// runtimes: called from the credential guard's hook (guard.sh), which every
// runtime with a pre-tool hook already runs.
//
// Judged: a shell command that runs a Crewly skill (`.../skills/.../execute.sh`)
// and contains, where the shell expands it (inside double quotes, unquoted, or
// in a here-document whose delimiter is not quoted):
//   - `$` followed by a digit;
//   - a backtick.
// Not judged: text in single quotes, `\$` and \`, a here-document with a quoted
// delimiter (<<'EOF'), `$(...)`, `$NAME`, `${NAME}`. `$<digit>` is also left
// alone in a command that defines a shell function, uses `set --`, or passes a
// script to `-c` (there it can be meant).
//
// Deny contract (same as the credential guard):
//   claude, codex, gemini  exit 2, reason on stderr (fed back to the agent)
//   antigravity            stdout {"decision":"deny","reason":"..."}, exit 0;
//                          an allowed call prints nothing
// Anything the hook cannot read or parse is allowed.
//
// Coverage limits: text built by another program is not seen; a runtime with no
// pre-tool hook is not covered.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const PREFIX = 'skill-text-guard:';
const SKILL_CALL = /\/skills\/[^\s'"`;|&]*\/execute\.sh(?![\w.-])/;
const POSITIONAL_MEANT = /\(\)\s*\{|\bfunction\s+\w|\bset\s+--|\s-l?c\s+['"]/;

/**
 * Find the text the shell would change in a command.
 *
 * @param {string} cmd - The command line
 * @returns {{ positionals: string[], backticks: string[] }} Each `$<digits>` with
 *   a few characters after it, and the start of each backtick span, in order
 */
export function expandedText(cmd) {
	const positionals = [];
	const backticks = [];
	const pendingHeredocs = [];
	/** Record what starts at `i` in `text`; returns how many characters it took (0 = nothing). */
	const note = (text, i) => {
		if (text[i] === '$') {
			const m = /^\$\d+/.exec(text.slice(i));
			if (!m) return 0;
			positionals.push(text.slice(i, i + m[0].length + 6).split('\n')[0]);
			return m[0].length;
		}
		if (text[i] === '`') {
			let end = i + 1;
			while (end < text.length && text[end] !== '`') end += text[end] === '\\' ? 2 : 1;
			const inner = text.slice(i + 1, end).split('\n')[0];
			backticks.push(inner.length > 24 ? `${inner.slice(0, 24)}…` : inner);
			return Math.min(end, text.length - 1) - i + 1;
		}
		return 0;
	};
	let i = 0;
	let inDouble = false;
	while (i < cmd.length) {
		const ch = cmd[i];
		if (ch === '\\') {
			i += 2;
			continue;
		}
		if (inDouble) {
			if (ch === '"') inDouble = false;
			else if (ch === '$' || ch === '`') {
				const n = note(cmd, i);
				if (n) {
					i += n;
					continue;
				}
			}
			i += 1;
			continue;
		}
		if (ch === "'") {
			const end = cmd.indexOf("'", i + 1);
			if (end === -1) break;
			i = end + 1;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			i += 1;
			continue;
		}
		if (ch === '$' || ch === '`') {
			i += note(cmd, i) || 1;
			continue;
		}
		if (ch === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<') {
			const m = /^<<-?[ \t]*(\\?)(['"]?)([A-Za-z_][\w-]*)\2/.exec(cmd.slice(i));
			if (m) {
				pendingHeredocs.push({ word: m[3], literal: Boolean(m[1] || m[2]), strip: m[0].startsWith('<<-') });
				i += m[0].length;
				continue;
			}
		}
		if (ch === '\n' && pendingHeredocs.length > 0) {
			i += 1;
			for (const doc of pendingHeredocs.splice(0)) {
				let used = 0;
				let closed = false;
				const lines = [];
				for (const line of cmd.slice(i).split('\n')) {
					used += line.length + 1;
					if ((doc.strip ? line.replace(/^\t+/, '') : line) === doc.word) {
						closed = true;
						break;
					}
					lines.push(line);
				}
				if (!doc.literal) {
					const text = lines.join('\n');
					for (let j = 0; j < text.length; j += 1) {
						if (text[j] === '\\') j += 1;
						else if (text[j] === '$' || text[j] === '`') j += Math.max(note(text, j) - 1, 0);
					}
				}
				i = closed ? i + used : cmd.length;
			}
			continue;
		}
		i += 1;
	}
	return { positionals, backticks };
}

/**
 * Judge one shell command.
 *
 * @param {unknown} cmd - The command line
 * @returns {string | null} Why it is blocked, or null when it may run
 */
export function judge(cmd) {
	if (typeof cmd !== 'string' || !SKILL_CALL.test(cmd)) return null;
	const found = expandedText(cmd);
	const positionals = POSITIONAL_MEANT.test(cmd) ? [] : found.positionals;
	if (positionals.length === 0 && found.backticks.length === 0) return null;
	const show = (list) => list.slice(0, 3).map((f) => `"${f}"`).join(', ');
	const lines = [`${PREFIX} BLOCKED before anything was sent. The shell would change your text.`];
	if (positionals.length > 0) {
		lines.push(`Dollar amounts: ${show(positionals)}. Inside double quotes $1, $14, $100 are shell variables that are empty, so "$1,000" arrives as ",000".`);
	}
	if (found.backticks.length > 0) {
		lines.push(`Backticks: ${show(found.backticks.map((b) => `\`${b}\``))}. Inside double quotes the shell runs the text between backticks as a command and puts its output there, so the reader gets an empty gap. (If you meant to run a command, write $(command) instead.)`);
	}
	lines.push(
		'Send the same text on stdin with a quoted here-document, which the shell leaves untouched:',
		"  bash <skill>/execute.sh <other flags> <<'EOF'",
		'  your text, with $1,000 and `code` written normally',
		'  EOF',
		'(Leave out the text argument or flag such as --content or --text. If this skill does not read stdin, write \\$ and \\` instead.)',
	);
	return lines.join('\n');
}

/**
 * The shell command of a pre-tool payload, in any runtime's shape.
 *
 * @param {unknown} input - Parsed hook JSON
 * @returns {string | null} The command, or null when the call is not a shell command
 */
export function shellCommandOf(input) {
	if (!input || typeof input !== 'object') return null;
	const tool = String(input.tool_name || input.toolCall?.name || '');
	const args = input.tool_input || input.toolCall?.args || {};
	const cmd = typeof args.command === 'string' ? args.command : typeof args.CommandLine === 'string' ? args.CommandLine : null;
	if (cmd === null) return null;
	const isShell = /^(bash|run_shell_command|run_command|shell|exec_command)$/i.test(tool);
	return isShell ? cmd : null;
}

let isMain = false;
try {
	isMain = Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
} catch {
	isMain = false;
}
if (isMain) {
	const format = process.argv[2] || 'claude';
	let raw = '';
	process.stdin.setEncoding('utf8');
	process.stdin.on('data', (d) => {
		raw += d;
	});
	process.stdin.on('end', () => {
		let reason = null;
		try {
			reason = judge(shellCommandOf(JSON.parse(raw)));
		} catch {
			process.exit(0);
		}
		if (!reason) process.exit(0);
		if (format === 'antigravity') {
			process.stdout.write(`${JSON.stringify({ decision: 'deny', reason })}\n`);
			process.exit(0);
		}
		process.stderr.write(`${reason}\n`);
		process.exit(2);
	});
}
