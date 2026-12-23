import { describeSlackFiles } from './slack-thread-context.service.js';
import { parseSlackFilesText, slackFileCards, slackFileKind, slackFilesOfRow } from './slack-message-files.js';

describe('slackFileCards', () => {
  it('keeps what a card and a later fetch need', () => {
    expect(
      slackFileCards([
        { id: 'F0VIDEO0001', name: 'xhs28_sidebyside.mp4', mimetype: 'video/mp4', filetype: 'mp4', size: 31_000_000, permalink: 'https://acme.slack.com/files/U1/F0VIDEO0001/xhs28_sidebyside.mp4', title: 'xhs28_sidebyside.mp4' },
        { title: 'notes', filetype: 'txt', alt_txt: 'my notes' },
      ]),
    ).toEqual([
      { id: 'F0VIDEO0001', name: 'xhs28_sidebyside.mp4', kind: 'video', mimeType: 'video/mp4', fileType: 'mp4', size: 31_000_000, permalink: 'https://acme.slack.com/files/U1/F0VIDEO0001/xhs28_sidebyside.mp4' },
      { name: 'notes', kind: 'file', fileType: 'txt', altText: 'my notes' },
    ]);
    expect(slackFileCards(undefined)).toEqual([]);
  });

  it('names the kind from the mimetype, then the filetype', () => {
    expect(slackFileKind('image/png', 'png')).toBe('image');
    expect(slackFileKind('audio/mp4', 'm4a')).toBe('audio');
    expect(slackFileKind(undefined, 'PDF')).toBe('pdf');
    expect(slackFileKind('application/zip', 'zip')).toBe('file');
  });
});

describe('parseSlackFilesText', () => {
  it('reads the owner\'s video back out of the stored line', () => {
    expect(parseSlackFilesText('[attachments: video "xhs28_sidebyside.mp4"]')).toEqual({
      files: [{ name: 'xhs28_sidebyside.mp4', kind: 'video' }],
      filesText: '[attachments: video "xhs28_sidebyside.mp4"]',
      text: '',
    });
  });

  it('round-trips what describeSlackFiles writes: several files, titles, alt text, typed files', () => {
    const line = describeSlackFiles([
      { name: 'IMG_4821.jpg', mimetype: 'image/jpeg', filetype: 'jpg', alt_txt: 'the venue; front entrance' },
      { name: 'deck.pdf', filetype: 'pdf', title: 'Q4 deck' },
      { title: 'notes', filetype: 'txt' },
      { name: 'say "hi".mov', mimetype: 'video/quicktime', title: 'take 2', alt_txt: 'waving' },
      { name: 'blob' },
    ]);
    const parsed = parseSlackFilesText(`see these ${line}\n`);
    expect(parsed?.text).toBe('see these');
    expect(parsed?.filesText).toBe(line);
    expect(parsed?.files).toEqual([
      { name: 'IMG_4821.jpg', kind: 'image', altText: 'the venue; front entrance' },
      { name: 'deck.pdf', kind: 'pdf', fileType: 'pdf', title: 'Q4 deck' },
      { name: 'notes', kind: 'file', fileType: 'txt' },
      { name: 'say "hi".mov', kind: 'video', title: 'take 2', altText: 'waving' },
      { name: 'blob', kind: 'file' },
    ]);
  });

  it('leaves alone text that is not such a line', () => {
    expect(parseSlackFilesText('hello')).toBeNull();
    expect(parseSlackFilesText('[attachments: video "a.mp4"] and then more words')).toBeNull();
    expect(parseSlackFilesText('[attachments: something else]')).toBeNull();
    expect(parseSlackFilesText('[attachments: ]')).toBeNull();
    expect(parseSlackFilesText(null)).toBeNull();
  });
});

describe('slackFilesOfRow', () => {
  const line = '[attachments: video "a.mp4"]';

  it('prefers the cards kept in metadata and still names the text they replace', () => {
    const stored = [{ id: 'F0VIDEO0001', name: 'a.mp4', kind: 'video' }];
    expect(slackFilesOfRow(line, { source: 'slack', slackFiles: stored })).toEqual({ files: stored, filesText: line });
    expect(slackFilesOfRow('no line', { source: 'slack', slackFiles: stored })).toEqual({ files: stored, filesText: null });
  });

  it('falls back to the text for rows stored before cards were kept', () => {
    expect(slackFilesOfRow(line, { source: 'slack' })).toEqual({ files: [{ name: 'a.mp4', kind: 'video' }], filesText: line });
    expect(slackFilesOfRow(line, { source: 'slack', slackFiles: ['junk', { kind: 'video' }] })).toEqual({ files: [{ name: 'a.mp4', kind: 'video' }], filesText: line });
  });

  it('only reads rows that came from Slack', () => {
    expect(slackFilesOfRow(line, { source: 'web_chat' })).toBeNull();
    expect(slackFilesOfRow(line, null)).toBeNull();
    expect(slackFilesOfRow('hello', { source: 'slack' })).toBeNull();
  });
});
