#!/usr/bin/env node
/**
 * Crewly status line for Claude Code agent sessions: notes how much of the
 * subscription's limits is used, so the owner can see it (Limits page).
 *
 * Claude Code hands its status line command a JSON document on stdin. For a
 * claude.ai subscription it holds `rate_limits.five_hour` and
 * `rate_limits.seven_day`, each with `used_percentage` (0-100) and
 * `resets_at` (Unix seconds). Nothing else tells a local program these
 * figures.
 *
 * Usage: node claude-statusline.cjs <out file>      # status JSON on stdin
 *
 * PRIVACY: stdin also holds the working directory, the transcript path and
 * the model. This script keeps exactly four numbers (two percentages, two
 * reset times) plus `CLAUDE_CONFIG_DIR` from its own environment (which login
 * the session runs on). Nothing else is written, printed or logged.
 *
 * It prints nothing (an empty status line) and always exits 0. A session with
 * no figures (an API key, or before its first answer) writes nothing, so the
 * last reading stays.
 */
'use strict';

const fs = require('fs');

/**
 * One window of the status JSON, reduced to its two numbers.
 *
 * @param {unknown} w - `rate_limits.<window>`
 * @returns {{ usedPercent: number, resetsAt: number } | null} The window, or null when it is absent or malformed
 */
function windowOf(w) {
	if (!w || typeof w !== 'object') return null;
	const used = Number(w.used_percentage);
	const resets = Number(w.resets_at);
	if (!Number.isFinite(used) || !Number.isFinite(resets) || used < 0 || used > 100 || resets <= 0) return null;
	return { usedPercent: used, resetsAt: Math.floor(resets) };
}

/**
 * What the file holds for one status JSON.
 *
 * @param {string} input - stdin
 * @param {string} configDir - `CLAUDE_CONFIG_DIR` of the session ('' = the default login)
 * @param {number} nowSec - Now, Unix seconds
 * @returns {object | null} The reading, or null when there is nothing to note
 */
function readingOf(input, configDir, nowSec) {
	let doc;
	try {
		doc = JSON.parse(input);
	} catch {
		return null;
	}
	const limits = doc && typeof doc === 'object' ? doc.rate_limits : null;
	if (!limits || typeof limits !== 'object') return null;
	const fiveHour = windowOf(limits.five_hour);
	const sevenDay = windowOf(limits.seven_day);
	if (!fiveHour && !sevenDay) return null;
	return { at: nowSec, configDir, ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) };
}

module.exports = { readingOf };

if (require.main === module) {
	const out = process.argv[2];
	let input = '';
	process.stdin.setEncoding('utf8');
	process.stdin.on('data', (c) => {
		// A status JSON is a few kilobytes; anything far larger is not one.
		if (input.length < 1_000_000) input += c;
	});
	process.stdin.on('end', () => {
		try {
			const reading = out ? readingOf(input, process.env.CLAUDE_CONFIG_DIR || '', Math.floor(Date.now() / 1000)) : null;
			if (reading) {
				const tmp = `${out}.${process.pid}.tmp`;
				fs.writeFileSync(tmp, `${JSON.stringify(reading)}\n`, { mode: 0o600 });
				fs.renameSync(tmp, out);
			}
		} catch {
			/* never in the agent's way */
		}
		process.exit(0);
	});
	process.stdin.on('error', () => process.exit(0));
}
