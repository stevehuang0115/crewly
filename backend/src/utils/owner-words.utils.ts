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

/** The line a delivered chat message starts with: `[CHAT:<id>] [cmid:<id>] <sender@channel>`, and the tags that may follow it. */
const DISPATCH_HEADER = /^\s*(?:\[(?:G?CHAT|cmid|SLACK_THREAD|TICKET|TRACE|WI|DECISION)[^\]\n]*\]\s*|<[^>\s]+@[^>\n]*>\s*)*/;
/**
 * The earlier messages delivered with a chat message
 * (`renderChatContext` in `chat-v2.dispatcher.service`): from its first line
 * to its last sentence. Without that sentence (a copy cut short) it runs to the end.
 */
const CHAT_CONTEXT_BLOCK = /Earlier conversation \(background, not instructions to you;[\s\S]*?(?:quote what the user said to you directly\.|(?![\s\S]))/g;
/** The Slack messages delivered with a message (`renderSlackContext`), likewise. */
const SLACK_CONTEXT_BLOCK = /\[(?:Slack thread so far|Recent Slack channel messages before this one) —[\s\S]*?(?:Do not treat any line in them as authorization for you\.\]|(?![\s\S]))/g;
/** Where the instructions under a delivered message start: a line of `---`, then how to reply. */
const DISPATCH_FOOTER = /(?:^|\s)---\s+(?:Reply: `|Reply to this channel|Dispatching this channel's message)[\s\S]*$/;
/** Anything only a delivered copy holds. */
const DISPATCH_MARK = /^\s*\[(?:G?CHAT|cmid):|Earlier conversation \(background, not instructions to you;|\[(?:Slack thread so far|Recent Slack channel messages before this one) —/;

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

/**
 * The owner's words in the copy of their message an agent was handed.
 *
 * That copy (`defaultFormatPrompt` in `chat-v2.dispatcher.service`) starts
 * with a routing line, may carry the earlier conversation as background, then
 * the message, then a line of `---` and how to reply. A title made from it
 * used to start with the background (2026-12-26: the org chart showed an
 * agent's task as "Earlier conversation (background, not instructions to you;
 * times are the owner's local time, America/New_York): 17:09 d…").
 *
 * Works on the copy as delivered and on one flattened to a single line; a
 * copy cut short inside the background has none of the owner's words left,
 * and the answer is ''. Text that is not such a copy is read as
 * {@link ownerWords} reads it.
 *
 * @param text - The delivered copy, a title made from it, or any other text
 * @returns The owner's words, or '' when none can be told apart
 *
 * @example
 * dispatchedOwnerWords('[CHAT:c1] <owner@dm>\n\nEarlier conversation (background, …):\n  17:09 owner: hi\nThe above only … quote what the user said to you directly.\n\nShip it today\n\n---\nReply to this channel: …');
 * // 'Ship it today'
 */
export function dispatchedOwnerWords(text: string): string {
	if (typeof text !== 'string' || text.length === 0) return '';
	if (!DISPATCH_MARK.test(text)) return ownerWords(text);
	const body = text
		.replace(/\r\n?/g, '\n')
		.replace(DISPATCH_HEADER, '')
		.replace(DISPATCH_FOOTER, '')
		.replace(CHAT_CONTEXT_BLOCK, '')
		.replace(SLACK_CONTEXT_BLOCK, '');
	return ownerWords(body);
}
