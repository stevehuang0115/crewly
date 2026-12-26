import { inboundFileHint } from './inbound-file-hint.utils.js';
import { ownerWords, splitOwnerMessage } from './owner-words.utils.js';

const FILE = '[Slack File: /Users/me/.crewly/tmp/slack-files/F0D07AB0UKF-Audio_Clip__2026-12-26_17_34_04_.m4a (Audio Clip (2026-12-26 17:34:04).m4a, audio/mp4, 184KB)]';
const HINT = inboundFileHint({ name: 'Audio Clip.m4a', mimetype: 'audio/mp4', localPath: '/Users/me/.crewly/tmp/slack-files/F0D07AB0UKF-Audio_Clip__2026-12-26_17_34_04_.m4a' }) as string;
const IMAGE = '[Slack Image: /Users/me/.crewly/tmp/slack-images/F0D0968LAQ1-IMG_7152.jpg (1320x2868), image/jpeg]';

describe('splitOwnerMessage', () => {
	it('leaves plain words alone', () => {
		expect(splitOwnerMessage('看看这个\n怎么判断的')).toEqual({ words: '看看这个\n怎么判断的', files: [] });
		expect(splitOwnerMessage('')).toEqual({ words: '', files: [] });
		expect(splitOwnerMessage('[Request] do [this] and <that>')).toEqual({ words: '[Request] do [this] and <that>', files: [] });
	});

	it('takes a voice message\'s file line and its hint out of the words', () => {
		expect(HINT.startsWith('[Hint: voice/audio or video file')).toBe(true);
		expect(splitOwnerMessage(`理由是什么 为什么不做\n${FILE}\n${HINT}`)).toEqual({ words: '理由是什么 为什么不做', files: ['Audio Clip (2026-12-26 17:34:04).m4a'] });
		expect(splitOwnerMessage(`${FILE}\n${HINT}`)).toEqual({ words: '', files: ['Audio Clip (2026-12-26 17:34:04).m4a'] });
	});

	it('takes out a hint or a file line cut off before its end', () => {
		const cut = `${FILE}\n${HINT}`.slice(0, 260);
		expect(cut).toContain('[Hint: voice/audio');
		expect(cut.endsWith(']')).toBe(false);
		expect(splitOwnerMessage(cut)).toEqual({ words: '', files: ['Audio Clip (2026-12-26 17:34:04).m4a'] });
		expect(splitOwnerMessage('[Message] [Slack File: /Users/yellowsunhy/.')).toEqual({ words: '[Message]', files: [] });
		expect(splitOwnerMessage('这个怎么 reset [Slack Image: /Users/yellowsunhy/.')).toEqual({ words: '这个怎么 reset', files: [] });
	});

	it('names pictures without Slack\'s id, and keeps the words around them', () => {
		expect(splitOwnerMessage(`一般别人还会加一个介绍的\n${IMAGE}\n这个应该不是 smartlife 的`)).toEqual({
			words: '一般别人还会加一个介绍的\n\n这个应该不是 smartlife 的',
			files: ['IMG_7152.jpg'],
		});
	});

	it('takes out the text of a file, a linked file and a failed-fetch note', () => {
		const text = [
			'看看这份报告',
			'[Slack File: /tmp/F1-report.pdf (report.pdf, application/pdf, 2663KB)]',
			'--- Extracted content from report.pdf ---',
			'page one [with brackets]',
			'page two',
			'--- End of report.pdf ---',
			'[Hint: PDF — only the start of its text is included above; use the PDF reading skill (pdf-tools): {"action":"read","input":"/tmp/F1-report.pdf"}.]',
			'[Slack File (linked): /tmp/F2-notes.txt (notes.txt, text/plain, 2KB)]',
			'--- Content of notes.txt ---',
			'a note',
			'--- End of notes.txt ---',
			'[Slack: the linked file https://x.slack.com/files/U1/F3/a.pdf could not be fetched automatically (403). Try `slack-file get https://x` before asking anyone to paste it.]',
			'谢谢',
		].join('\n');
		expect(splitOwnerMessage(text)).toEqual({ words: '看看这份报告\n\n谢谢', files: ['report.pdf', 'notes.txt'] });
	});

	it('takes out extracted text that was cut off before its end line', () => {
		expect(splitOwnerMessage('看看\n--- Extracted content from a.pdf ---\npage one\npage tw')).toEqual({ words: '看看', files: [] });
	});
});

describe('ownerWords', () => {
	it('is the words, or the files\' names when files were sent alone', () => {
		expect(ownerWords(`理由是什么\n${FILE}\n${HINT}`)).toBe('理由是什么');
		expect(ownerWords(`${FILE}\n${HINT}`)).toBe('Audio Clip (2026-12-26 17:34:04).m4a');
		expect(ownerWords(`${IMAGE}\n${FILE}`)).toBe('IMG_7152.jpg, Audio Clip (2026-12-26 17:34:04).m4a');
		expect(ownerWords('[Hint: voice/audio or video file — use the transcribe-audio skill: {"')).toBe('');
	});
});
