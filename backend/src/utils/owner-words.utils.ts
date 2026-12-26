/**
 * What the owner wrote, without what Crewly adds for the agent.
 *
 * The copy of an owner's message an agent reads carries lines the owner never
 * typed: where a file they sent is on this computer (`[Slack File: …]`,
 * `[Slack Image: …]`), which skill reads it (`[Hint: …]`), the text taken out
 * of a PDF, a note that a linked file could not be fetched. A message's own
 * view shows files from those lines; a title or a one-line preview must not
 * show the lines themselves (2026-12-26: a to-do row titled
 * `[Hint: voice/audio or video file — use the transcribe-audio skill: {"…`).
 *
 * @module utils/owner-words.utils
 */

/** A message split into the owner's words and the files they sent. */
export interface OwnerMessageParts {
	/** The words, lines kept */
	words: string;
	/** Names of the files, in order */
	files: string[];
}

/** `PATH (NAME, MIME, SIZE)`: the name may hold parentheses and commas. */
const FILE_INNER = /^.*?\.[A-Za-z0-9]{1,6} \((.*), [^,()]+, [^,()]+\)$/;
/** `PATH (WxH), MIME` or `PATH, MIME`. */
const IMAGE_INNER = /^(.*?\.[A-Za-z0-9]{1,6})(?: \(\d+x\d+\))?(?:, [^,()\s]+)?$/;
/** Slack's id in front of a downloaded file's name. */
const SLACK_ID_PREFIX = /^F[A-Z0-9]{6,14}-(?=.)/;
/** Text taken out of a file, between its two marker lines. */
const EXTRACTED_BLOCK = /^--- (?:Extracted content from|Content of) (.+) ---\n[\s\S]*?(?:\n--- End of \1 ---$|(?![\s\S]))/gm;
/** A file line, whole or cut off before its closing bracket. */
const FILE_NOTE = /\[Slack (File(?: \(linked\))?|Image):\s*([^\]\n]*)(?:\]\.?|$)/gm;
/** A hint runs to the end of its line (its JSON may hold brackets), whole or cut off. */
const HINT_NOTE = /\[Hint:[^\n]*/g;
/** Any other note Crewly adds about Slack (a linked file that could not be fetched). */
const SLACK_NOTE = /\[Slack: [^\]\n]*(?:\]|$)/gm;

/** The last part of a path. */
function baseName(p: string): string {
	return p.split(/[\\/]/).pop() ?? p;
}

/**
 * Split an owner's message into their words and the files they sent.
 *
 * @param text - The message as stored (the agent's copy)
 * @returns The words and the files' names
 *
 * @example
 * splitOwnerMessage('听听这个\n[Slack File: /tmp/F0D07AB0UKF-a.m4a (Audio Clip.m4a, audio/mp4, 184KB)]\n[Hint: voice/audio or video file — …]');
 * // { words: '听听这个', files: ['Audio Clip.m4a'] }
 */
export function splitOwnerMessage(text: string): OwnerMessageParts {
	if (typeof text !== 'string' || text.length === 0) return { words: '', files: [] };
	const files: string[] = [];
	const words = text
		.replace(/\r\n?/g, '\n')
		.replace(EXTRACTED_BLOCK, '')
		.replace(HINT_NOTE, '')
		.replace(FILE_NOTE, (_m, kind: string, inner: string) => {
			const whole = inner.trim();
			if (kind === 'Image') {
				const at = IMAGE_INNER.exec(whole)?.[1];
				if (at) files.push(baseName(at).replace(SLACK_ID_PREFIX, ''));
			} else {
				const name = FILE_INNER.exec(whole)?.[1];
				if (name) files.push(name.trim());
			}
			return '';
		})
		.replace(SLACK_NOTE, '')
		.split('\n')
		.map((line) => line.replace(/[ \t]+/g, ' ').trim())
		.filter((line, i, all) => line.length > 0 || (i > 0 && all[i - 1]!.length > 0))
		.join('\n')
		.trim();
	return { words, files };
}

/**
 * The line that stands for an owner's message where only words fit (a title,
 * a preview): their words, or the names of the files when they sent files alone.
 *
 * @param text - The message as stored
 * @returns The words, the files' names, or '' when there is neither
 *
 * @example
 * ownerWords('[Slack File: /tmp/F1-a.m4a (Audio Clip.m4a, audio/mp4, 184KB)]\n[Hint: voice/audio or video file — …]'); // 'Audio Clip.m4a'
 */
export function ownerWords(text: string): string {
	const { words, files } = splitOwnerMessage(text);
	return words || files.join(', ');
}
