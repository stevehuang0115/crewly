import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PORTAL_FILE_OPEN_CONSTANTS } from '../../constants.js';
import {
  contentTypeFor,
  fetchSlackFileOfMessage,
  listMessageFiles,
  MessageFileOpener,
  OpenFileError,
  type FetchedSlackFile,
  type MessageFileSources,
  type SlackRemoteFileRequest,
} from './message-file-open.js';

describe('listMessageFiles', () => {
  it('reads Slack markers, shared files and uploads by the name the portal shows', () => {
    const files = listMessageFiles({
      content:
        '[Slack File: /h/.crewly/tmp/slack-files/F1-Audio_Clip.m4a (Audio Clip (2026-12-18 17:01:39).m4a, audio/mp4, 237KB)]\n[Hint: use transcribe]\nShared report.pdf',
      metadata: { files: [{ name: 'report.pdf', path: '/p/report.pdf' }, { path: '/p/x.png' }, 'junk'] },
      attachments: [{ name: 'photo.jpg', mimeType: 'image/jpeg', path: '/a/1.jpg' }],
    });
    expect(files).toEqual([
      { name: 'photo.jpg', path: '/a/1.jpg', mimeType: 'image/jpeg', origin: 'upload' },
      { name: 'Audio Clip (2026-12-18 17:01:39).m4a', path: '/h/.crewly/tmp/slack-files/F1-Audio_Clip.m4a', mimeType: 'audio/mp4', origin: 'slack' },
      { name: 'report.pdf', path: '/p/report.pdf', mimeType: '', origin: 'shared' },
      { name: 'x.png', path: '/p/x.png', mimeType: '', origin: 'shared' },
    ]);
  });

  it('reads pictures posted in Slack by their name without Slack\'s id, and linked files', () => {
    const files = listMessageFiles({
      content: [
        'look',
        '[Slack Image: /h/.crewly/tmp/slack-images/F0CUKDV40GM-IMG_7046.png (1320x2868), image/png]',
        '[Slack Image: /h/.crewly/tmp/slack-images/F0CUKDV40GN-IMG_7046.png, image/png]',
        '[Slack Image: /h/.crewly/tmp/slack-images/F0CUKDV40GP-my shot (2).jpg (10x20), image/jpeg]',
        '[Slack File (linked): /h/.crewly/tmp/slack-files/F2-plan.pdf (plan.pdf, application/pdf, 12KB)]',
      ].join('\n'),
      metadata: null,
      attachments: [],
    });
    expect(files).toEqual([
      { name: 'plan.pdf', path: '/h/.crewly/tmp/slack-files/F2-plan.pdf', mimeType: 'application/pdf', origin: 'slack' },
      { name: 'IMG_7046.png', path: '/h/.crewly/tmp/slack-images/F0CUKDV40GM-IMG_7046.png', mimeType: 'image/png', origin: 'slack' },
      { name: 'F0CUKDV40GN-IMG_7046.png', path: '/h/.crewly/tmp/slack-images/F0CUKDV40GN-IMG_7046.png', mimeType: 'image/png', origin: 'slack' },
      { name: 'my shot (2).jpg', path: '/h/.crewly/tmp/slack-images/F0CUKDV40GP-my shot (2).jpg', mimeType: 'image/jpeg', origin: 'slack' },
    ]);
  });

  it('guesses a content type from the extension when none was recorded', () => {
    expect(contentTypeFor('', 'a.PNG')).toBe('image/png');
    expect(contentTypeFor('application/octet-stream', 'v.m4a')).toBe('audio/mp4');
    expect(contentTypeFor('audio/mp4', 'x')).toBe('audio/mp4');
    expect(contentTypeFor('nonsense', 'x.bin')).toBe('application/octet-stream');
  });
});

describe('MessageFileOpener', () => {
  let root: string;
  let home: string;
  let slackDir: string;
  let uploadDir: string;
  let project: string;
  let temp: string;
  let sources: Map<string, MessageFileSources>;
  let uploads: Array<{ file: string; size: number; opts: Record<string, unknown> }>;
  let clock: number;
  let opener: MessageFileOpener;

  const write = (file: string, bytes = 10): string => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(bytes, 1));
    return file;
  };
  const slackMarker = (file: string, name: string): string => `[Slack File: ${file} (${name}, audio/mp4, 1KB)]`;
  const msg = (id: string, src: Partial<MessageFileSources>): void => {
    sources.set(id, { content: '', metadata: null, attachments: [], ...src });
  };
  const code = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return 'ok';
    } catch (err) {
      return err instanceof OpenFileError ? err.code : `other: ${String(err)}`;
    }
  };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mfo-')));
    home = path.join(root, 'home', '.crewly');
    slackDir = path.join(home, 'tmp', 'slack-files');
    uploadDir = path.join(home, 'chat-attachments');
    project = path.join(root, 'project');
    temp = path.join(root, 'temp');
    for (const d of [slackDir, uploadDir, project, temp]) fs.mkdirSync(d, { recursive: true });
    sources = new Map();
    uploads = [];
    clock = Date.parse('2026-12-18T10:00:00Z');
    opener = new MessageFileOpener({
      getSources: (id) => sources.get(id) ?? null,
      upload: async (file, size, opts) => {
        uploads.push({ file, size, opts });
        return { handoffId: `hf_${uploads.length}` };
      },
      slackFilesDir: () => slackDir,
      slackImagesDir: () => path.join(home, 'tmp', 'slack-images'),
      attachmentsDir: () => uploadDir,
      crewlyHomes: () => [home],
      projectDirs: async () => [project],
      tempDirs: () => [temp],
      now: () => clock,
    });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('uploads a Slack voice note as a 15-minute handoff with its name and type', async () => {
    const file = write(path.join(slackDir, 'F1-Audio.m4a'), 1234);
    msg('m1', { content: slackMarker(file, 'Audio Clip (1).m4a') });
    const opened = await opener.open('m1', 'Audio Clip (1).m4a');
    expect(opened).toEqual({
      handoffId: 'hf_1',
      fileName: 'Audio Clip (1).m4a',
      mimeType: 'audio/mp4',
      sizeBytes: 1234,
      expiresAt: '2026-12-18T10:15:00.000Z',
    });
    expect(uploads[0]).toMatchObject({ file, size: 1234, opts: { fileName: 'Audio Clip (1).m4a', contentType: 'audio/mp4', ttlMinutes: PORTAL_FILE_OPEN_CONSTANTS.TTL_MINUTES } });
  });

  describe('a Slack file this machine never downloaded', () => {
    const line = '[attachments: video "xhs28_sidebyside.mp4"]';
    const meta = { source: 'slack', slackChannelId: 'C0ROOM0001', slackTs: '1766000000.000200', slackThreadTs: '1766000000.000100', slackBackfill: true };
    let requests: SlackRemoteFileRequest[];
    const withFetch = (fetchSlackFile: (req: SlackRemoteFileRequest) => Promise<{ path: string; mimeType: string }>): void => {
      requests = [];
      opener = new MessageFileOpener({
        getSources: (id) => sources.get(id) ?? null,
        upload: async (file, size, opts) => {
          uploads.push({ file, size, opts });
          return { handoffId: `hf_${uploads.length}` };
        },
        slackFilesDir: () => slackDir,
        slackImagesDir: () => path.join(home, 'tmp', 'slack-images'),
        attachmentsDir: () => uploadDir,
        crewlyHomes: () => [home],
        projectDirs: async () => [project],
        tempDirs: () => [temp],
        now: () => clock,
        fetchSlackFile: async (req) => {
          requests.push(req);
          return fetchSlackFile(req);
        },
      });
    };

    it('is fetched from Slack through the message when the row only has the [attachments: …] line', async () => {
      withFetch(async () => ({ path: write(path.join(slackDir, 'F0VIDEO0001-xhs28_sidebyside.mp4'), 500), mimeType: 'video/mp4' }));
      msg('m1', { content: line, metadata: meta });
      const opened = await opener.open('m1', 'xhs28_sidebyside.mp4');
      expect(opened).toMatchObject({ handoffId: 'hf_1', fileName: 'xhs28_sidebyside.mp4', mimeType: 'video/mp4', sizeBytes: 500 });
      expect(requests).toEqual([{ channelId: 'C0ROOM0001', ts: '1766000000.000200', threadTs: '1766000000.000100', name: 'xhs28_sidebyside.mp4' }]);
    });

    it('is fetched by its Slack id when the row kept it', async () => {
      withFetch(async () => ({ path: write(path.join(slackDir, 'F0VIDEO0001-a.mp4'), 9), mimeType: 'application/octet-stream' }));
      msg('m1', { content: line, metadata: { ...meta, slackFiles: [{ id: 'F0VIDEO0001', name: 'a.mp4', kind: 'video', mimeType: 'video/mp4' }] } });
      expect(await opener.open('m1', 'a.mp4')).toMatchObject({ fileName: 'a.mp4', mimeType: 'video/mp4' });
      expect(requests[0]).toMatchObject({ fileId: 'F0VIDEO0001', name: 'a.mp4' });
    });

    it('passes on why Slack did not give it, and refuses a fetched path outside the Slack folder', async () => {
      withFetch(async () => {
        throw new OpenFileError('too_large', 'The file is larger than 25 MB.');
      });
      msg('m1', { content: line, metadata: meta });
      expect(await code(opener.open('m1', 'xhs28_sidebyside.mp4'))).toBe('too_large');
      withFetch(async () => ({ path: write(path.join(project, 'elsewhere.mp4')), mimeType: 'video/mp4' }));
      expect(await code(opener.open('m1', 'xhs28_sidebyside.mp4'))).toBe('refused');
    });

    it('asks Slack for nothing unless the row is from Slack, names that file, and has a real channel and ts', async () => {
      withFetch(async () => ({ path: write(path.join(slackDir, 'x.mp4')), mimeType: 'video/mp4' }));
      msg('other-name', { content: line, metadata: meta });
      msg('not-slack', { content: line, metadata: { ...meta, source: 'web_chat' } });
      msg('typed', { content: line, metadata: null });
      msg('bad-channel', { content: line, metadata: { ...meta, slackChannelId: '../../etc' } });
      msg('bad-ts', { content: line, metadata: { ...meta, slackTs: 'p1' } });
      expect(await code(opener.open('other-name', 'secret.mp4'))).toBe('file_not_found');
      for (const id of ['not-slack', 'typed', 'bad-channel', 'bad-ts']) {
        expect(await code(opener.open(id, 'xhs28_sidebyside.mp4'))).toBe('file_not_found');
      }
      expect(requests).toEqual([]);
    });

    it('fetches a picture again that was cleaned up here, and puts it back where it was', async () => {
      const gone = path.join(home, 'tmp', 'slack-images', 'F0D021HF4KW-IMG_7097.png');
      withFetch(async () => ({ path: write(path.join(slackDir, 'F0D021HF4KW-IMG_7097.png'), 321), mimeType: 'image/png' }));
      msg('m1', { content: `motion?\n[Slack Image: ${gone} (1320x2868), image/png]`, metadata: meta });
      expect(await opener.open('m1', 'IMG_7097.png')).toMatchObject({ fileName: 'IMG_7097.png', mimeType: 'image/png', sizeBytes: 321 });
      expect(requests).toEqual([{ channelId: 'C0ROOM0001', ts: '1766000000.000200', threadTs: '1766000000.000100', textFileId: 'F0D021HF4KW', name: 'IMG_7097.png' }]);
      expect(uploads[0].file).toBe(gone);
      clock += 60 * 60_000;
      await opener.open('m1', 'IMG_7097.png');
      expect(requests).toHaveLength(1);
    });

    it('does not ask Slack for a cleaned-up file outside the Slack folders, or of a row that is not from Slack', async () => {
      withFetch(async () => ({ path: write(path.join(slackDir, 'x.png')), mimeType: 'image/png' }));
      const image = (p: string): string => `[Slack Image: ${p} (1x1), image/png]`;
      msg('elsewhere', { content: image(path.join(home, 'secrets', 'F0D021HF4KW-a.png')), metadata: meta });
      msg('climbs', { content: image(`${home}/tmp/slack-images/../../F0D021HF4KW-a.png`), metadata: meta });
      msg('typed', { content: image(path.join(home, 'tmp', 'slack-images', 'F0D021HF4KW-a.png')), metadata: null });
      for (const id of ['elsewhere', 'climbs', 'typed']) expect(await code(opener.open(id, 'a.png'))).toBe('file_missing');
      expect(requests).toEqual([]);
    });

    it('without a Slack fetcher such a file is simply not found', async () => {
      msg('m1', { content: line, metadata: meta });
      expect(await code(opener.open('m1', 'xhs28_sidebyside.mp4'))).toBe('file_not_found');
    });
  });

  describe('fetchSlackFileOfMessage', () => {
    const file = (name: string, others?: string[]): FetchedSlackFile => ({ meta: { name, mimetype: 'video/mp4', ...(others ? { otherFileIds: others } : {}) }, localPath: `/s/${name}` });

    it('fetches by id, or through the message link (thread reply included)', async () => {
      const refs: string[] = [];
      const get = async (ref: string): Promise<FetchedSlackFile> => {
        refs.push(ref);
        return file('a.mp4');
      };
      expect(await fetchSlackFileOfMessage(get, { fileId: 'F0VIDEO0001', channelId: 'C0ROOM0001', ts: '1766000000.000200', name: 'a.mp4' }, 10)).toEqual({ path: '/s/a.mp4', mimeType: 'video/mp4' });
      await fetchSlackFileOfMessage(get, { channelId: 'C0ROOM0001', ts: '1766000000.000200', threadTs: '1766000000.000100', name: 'a.mp4' }, 10);
      await fetchSlackFileOfMessage(get, { channelId: 'C0ROOM0001', ts: '1766000000.000200', threadTs: '1766000000.000200', name: 'a.mp4' }, 10);
      expect(refs).toEqual([
        'F0VIDEO0001',
        'https://slack.com/archives/C0ROOM0001/p1766000000000200?thread_ts=1766000000.000100',
        'https://slack.com/archives/C0ROOM0001/p1766000000000200',
      ]);
    });

    it('finds the named file among a message\'s other files', async () => {
      const get = async (ref: string): Promise<FetchedSlackFile> => (ref.startsWith('https://') ? file('first.png', ['F0SECOND001', 'F0THIRD0001']) : file(ref === 'F0THIRD0001' ? 'third.mp4' : 'second.pdf'));
      expect(await fetchSlackFileOfMessage(get, { channelId: 'C0ROOM0001', ts: '1766000000.000200', name: 'third.mp4' }, 10)).toEqual({ path: '/s/third.mp4', mimeType: 'video/mp4' });
      expect(await code(fetchSlackFileOfMessage(get, { channelId: 'C0ROOM0001', ts: '1766000000.000200', name: 'nope.mp4' }, 10))).toBe('file_not_found');
    });

    it('an id read from the text picks among the message\'s files and is never fetched on its own', async () => {
      const asked: string[] = [];
      const get2 = async (ref: string): Promise<{ meta: { id: string; name: string; mimetype: string; otherFileIds?: string[] }; localPath: string }> => {
        asked.push(ref);
        if (ref.startsWith('https:')) return { meta: { id: 'F0FIRST0001', name: 'My photo.png', mimetype: 'image/png', otherFileIds: ['F0SECOND001'] }, localPath: '/s/1' };
        return { meta: { id: ref, name: 'Other photo.png', mimetype: 'image/png' }, localPath: `/s/${ref}` };
      };
      const at = { channelId: 'C0ROOM0001', ts: '1766000000.000200' };
      expect(await fetchSlackFileOfMessage(get2, { ...at, textFileId: 'F0FIRST0001', name: 'My_photo.png' }, 10)).toEqual({ path: '/s/1', mimeType: 'image/png' });
      expect(await fetchSlackFileOfMessage(get2, { ...at, textFileId: 'F0SECOND001', name: 'Other_photo.png' }, 10)).toEqual({ path: '/s/F0SECOND001', mimeType: 'image/png' });
      expect(await code(fetchSlackFileOfMessage(get2, { ...at, textFileId: 'F0FOREIGN01', name: 'stolen.png' }, 10))).toBe('file_not_found');
      expect(asked).not.toContain('F0FOREIGN01');
    });

    it('words a file over the cap as too large and any other Slack refusal as missing', async () => {
      const tooLarge = Object.assign(new Error('File is 99 bytes; the limit is 10'), { code: 'too_large' });
      const req = { channelId: 'C0ROOM0001', ts: '1766000000.000200', name: 'a.mp4' };
      expect(await code(fetchSlackFileOfMessage(async () => Promise.reject(tooLarge), req, 10))).toBe('too_large');
      expect(await fetchSlackFileOfMessage(async () => Promise.reject(tooLarge), req, 10).catch((e: unknown) => e)).toMatchObject({ maxBytes: 10 });
      expect(await code(fetchSlackFileOfMessage(async () => Promise.reject(Object.assign(new Error('gone'), { code: 'file_deleted' })), req, 10))).toBe('file_missing');
    });
  });

  it('uploads a picture posted in Slack, and refuses an image marker that points elsewhere', async () => {
    const file = write(path.join(home, 'tmp', 'slack-images', 'F0CUKDV40GM-IMG_7046.png'), 77);
    const outside = write(path.join(home, 'secrets', 'F0CUKDV40GM-key.png'), 5);
    msg('m1', { content: `see\n[Slack Image: ${file} (1320x2868), image/png]` });
    msg('m2', { content: `[Slack Image: ${outside} (1x1), image/png]` });
    const opened = await opener.open('m1', 'IMG_7046.png');
    expect(opened).toMatchObject({ fileName: 'IMG_7046.png', mimeType: 'image/png', sizeBytes: 77 });
    expect(uploads[0]).toMatchObject({ file, opts: { contentType: 'image/png' } });
    expect(await code(opener.open('m2', 'key.png'))).toBe('refused');
  });

  it('reuses an upload while it has a few minutes left, then uploads again', async () => {
    const file = write(path.join(slackDir, 'F1.m4a'));
    msg('m1', { content: slackMarker(file, 'a.m4a') });
    await opener.open('m1', 'a.m4a');
    clock += 10 * 60_000;
    expect((await opener.open('m1', 'a.m4a')).handoffId).toBe('hf_1');
    clock += 3 * 60_000;
    expect((await opener.open('m1', 'a.m4a')).handoffId).toBe('hf_2');
  });

  it('refuses a Slack marker that points outside the Slack files folder (text anyone can type)', async () => {
    const secret = write(path.join(project, 'notes.txt'));
    msg('m1', { content: slackMarker(secret, 'notes.txt') });
    expect(await code(opener.open('m1', 'notes.txt'))).toBe('refused');
    expect(uploads).toHaveLength(0);
  });

  it('refuses a link inside the Slack folder that leads outside it', async () => {
    const outside = write(path.join(root, 'outside.m4a'));
    const link = path.join(slackDir, 'F2.m4a');
    fs.symlinkSync(outside, link);
    msg('m1', { content: slackMarker(link, 'b.m4a') });
    expect(await code(opener.open('m1', 'b.m4a'))).toBe('refused');
  });

  it('opens an agent\'s shared file in a project or temp folder, but not Crewly\'s own files or secrets', async () => {
    const report = write(path.join(project, 'out', 'report.pdf'));
    const shot = write(path.join(temp, 'scratch', 'nearby2.png'));
    const config = write(path.join(home, 'teams', 'team.json'));
    const key = write(path.join(project, '.env'));
    msg('m1', { content: 'Shared report.pdf', metadata: { files: [{ name: 'report.pdf', path: report }] } });
    msg('m2', { content: 'Shared nearby2.png', metadata: { files: [{ name: 'nearby2.png', path: shot }] } });
    msg('m3', { metadata: { files: [{ name: 'team.json', path: config }] } });
    msg('m4', { metadata: { files: [{ name: '.env', path: key }] } });
    expect((await opener.open('m1', 'report.pdf')).mimeType).toBe('application/pdf');
    expect((await opener.open('m2', 'nearby2.png')).mimeType).toBe('image/png');
    expect(await code(opener.open('m3', 'team.json'))).toBe('refused');
    expect(await code(opener.open('m4', '.env'))).toBe('refused');
  });

  it('opens an uploaded chat attachment only inside the attachments folder', async () => {
    const ok = write(path.join(uploadDir, 'a1.jpg'));
    const bad = write(path.join(project, 'b.jpg'));
    msg('m1', { attachments: [{ name: 'photo.jpg', mimeType: 'image/jpeg', path: ok }] });
    msg('m2', { attachments: [{ name: 'other.jpg', mimeType: 'image/jpeg', path: bad }] });
    expect((await opener.open('m1', 'photo.jpg')).fileName).toBe('photo.jpg');
    expect(await code(opener.open('m2', 'other.jpg'))).toBe('refused');
  });

  it('says why: no message, no such file, file gone, too large, upload failed', async () => {
    expect(await code(opener.open('nope', 'a'))).toBe('message_not_found');
    msg('m1', { content: slackMarker(path.join(slackDir, 'gone.m4a'), 'gone.m4a') });
    expect(await code(opener.open('m1', 'other.m4a'))).toBe('file_not_found');
    expect(await code(opener.open('m1', 'gone.m4a'))).toBe('file_missing');

    const big = path.join(slackDir, 'big.mp4');
    fs.writeFileSync(big, '');
    fs.truncateSync(big, PORTAL_FILE_OPEN_CONSTANTS.MAX_FILE_BYTES + 1);
    msg('m2', { content: slackMarker(big, 'big.mp4') });
    expect(await code(opener.open('m2', 'big.mp4'))).toBe('too_large');

    const file = write(path.join(slackDir, 'ok.m4a'));
    msg('m3', { content: slackMarker(file, 'ok.m4a') });
    const failing = new MessageFileOpener({
      getSources: (id) => sources.get(id) ?? null,
      upload: async () => {
        throw new Error('Cloud down');
      },
      slackFilesDir: () => slackDir,
      attachmentsDir: () => uploadDir,
      crewlyHomes: () => [home],
      projectDirs: async () => [],
    });
    expect(await code(failing.open('m3', 'ok.m4a'))).toBe('upload_failed');
  });

  describe('openTracked (a portal that follows the upload)', () => {
    type Upload = (file: string, size: number, opts: { ttlMinutes: number; timeoutMs: number; onProgress?: (sent: number) => void }) => Promise<{ handoffId: string }>;
    const tracked = (upload: Upload, extra: { trackedWaitMs?: number } = {}): MessageFileOpener =>
      new MessageFileOpener({
        getSources: (id) => sources.get(id) ?? null,
        upload: upload as never,
        slackFilesDir: () => slackDir,
        attachmentsDir: () => uploadDir,
        crewlyHomes: () => [home],
        projectDirs: async () => [project],
        tempDirs: () => [temp],
        now: () => clock,
        trackedWaitMs: extra.trackedWaitMs ?? 20,
      });
    const sparse = (file: string, bytes: number): string => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
      fs.truncateSync(file, bytes);
      return file;
    };
    /** An upload the test finishes by hand. */
    const held = (): { upload: Upload; calls: Array<Parameters<Upload>>; finish: (i?: number) => void; fail: (err: unknown, i?: number) => void } => {
      const calls: Array<Parameters<Upload>> = [];
      const ends: Array<{ resolve: (v: { handoffId: string }) => void; reject: (e: unknown) => void }> = [];
      return {
        calls,
        upload: (file, size, opts) =>
          new Promise((resolve, reject) => {
            calls.push([file, size, opts]);
            ends.push({ resolve, reject });
          }),
        finish: (i = ends.length - 1) => ends[i].resolve({ handoffId: `hf_big${i + 1}` }),
        fail: (err, i = ends.length - 1) => ends[i].reject(err),
      };
    };

    it('answers a small file in one go, as a 15-minute copy', async () => {
      const file = write(path.join(slackDir, 'F1-a.m4a'), 100);
      msg('m1', { content: slackMarker(file, 'a.m4a') });
      const t = tracked(async (f, size, opts) => {
        uploads.push({ file: f, size, opts });
        return { handoffId: 'hf_small' };
      });
      expect(await t.openTracked('m1', 'a.m4a')).toEqual({
        ready: { handoffId: 'hf_small', fileName: 'a.m4a', mimeType: 'audio/mp4', sizeBytes: 100, expiresAt: '2026-12-18T10:15:00.000Z' },
      });
      expect(uploads[0].opts).toMatchObject({ ttlMinutes: PORTAL_FILE_OPEN_CONSTANTS.TTL_MINUTES, timeoutMs: PORTAL_FILE_OPEN_CONSTANTS.TRACKED_IDLE_TIMEOUT_MS });
      // Asked again: the same copy, no second upload.
      expect(await t.openTracked('m1', 'a.m4a')).toMatchObject({ ready: { handoffId: 'hf_small' } });
      expect(uploads).toHaveLength(1);
    });

    it('opens a video over 50 MB: progress while it uploads, then an hour-long copy; the one-answer way still refuses it', async () => {
      const size = PORTAL_FILE_OPEN_CONSTANTS.MAX_FILE_BYTES * 3;
      const big = sparse(path.join(project, 'out', 'film.mp4'), size);
      msg('m1', { content: 'Shared film.mp4', metadata: { files: [{ name: 'film.mp4', path: big }] } });
      const h = held();
      const t = tracked(h.upload);

      const first = await t.openTracked('m1', 'film.mp4');
      expect(first).toEqual({ uploading: { status: 'uploading', fileName: 'film.mp4', mimeType: 'video/mp4', sizeBytes: size, sentBytes: 0 } });
      expect(h.calls[0][2]).toMatchObject({ ttlMinutes: PORTAL_FILE_OPEN_CONSTANTS.LARGE_TTL_MINUTES });

      h.calls[0][2].onProgress?.(size / 2);
      expect(await t.openTracked('m1', 'film.mp4')).toMatchObject({ uploading: { sentBytes: size / 2 } });
      // Progress never runs backwards or past the end.
      h.calls[0][2].onProgress?.(10);
      h.calls[0][2].onProgress?.(size * 2);
      expect(await t.openTracked('m1', 'film.mp4')).toMatchObject({ uploading: { sentBytes: size } });
      expect(h.calls).toHaveLength(1);

      h.finish();
      expect(await t.openTracked('m1', 'film.mp4')).toEqual({
        ready: { handoffId: 'hf_big1', fileName: 'film.mp4', mimeType: 'video/mp4', sizeBytes: size, expiresAt: '2026-12-18T11:00:00.000Z' },
      });
      // The copy is reused until it has only a few minutes left; then the file is sent again.
      clock += 50 * 60_000;
      expect(await t.openTracked('m1', 'film.mp4')).toMatchObject({ ready: { handoffId: 'hf_big1' } });
      clock += 8 * 60_000;
      expect(await t.openTracked('m1', 'film.mp4')).toMatchObject({ uploading: { sentBytes: 0 } });
      expect(h.calls).toHaveLength(2);

      expect(await code(t.open('m1', 'film.mp4'))).toBe('too_large');
    });

    it('two requests for the same file follow one upload', async () => {
      const big = sparse(path.join(project, 'film.mp4'), PORTAL_FILE_OPEN_CONSTANTS.MAX_FILE_BYTES + 1);
      msg('m1', { content: '', metadata: { files: [{ name: 'film.mp4', path: big }] } });
      const h = held();
      const t = tracked(h.upload);
      const [a, b] = await Promise.all([t.openTracked('m1', 'film.mp4'), t.openTracked('m1', 'film.mp4')]);
      expect(a).toHaveProperty('uploading');
      expect(b).toHaveProperty('uploading');
      expect(h.calls).toHaveLength(1);
    });

    it('checks the file before anything is sent: over 2 GB, gone, a secret, outside the allowed folders', async () => {
      const huge = sparse(path.join(project, 'huge.mp4'), PORTAL_FILE_OPEN_CONSTANTS.TRACKED_MAX_FILE_BYTES + 1);
      msg('m1', { content: '', metadata: { files: [{ name: 'huge.mp4', path: huge }, { name: 'gone.mp4', path: path.join(project, 'gone.mp4') }, { name: '.env', path: write(path.join(project, '.env')) }, { name: 'x.mp4', path: write(path.join(root, 'elsewhere', 'x.mp4')) }] } });
      const h = held();
      const t = tracked(h.upload);
      const err = await t.openTracked('m1', 'huge.mp4').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OpenFileError);
      expect(err).toMatchObject({ code: 'too_large', status: 413, maxBytes: PORTAL_FILE_OPEN_CONSTANTS.TRACKED_MAX_FILE_BYTES });
      expect(await code(t.openTracked('m1', 'gone.mp4'))).toBe('file_missing');
      expect(await code(t.openTracked('m1', '.env'))).toBe('refused');
      expect(await code(t.openTracked('m1', 'x.mp4'))).toBe('refused');
      expect(await code(t.openTracked('nope', 'x.mp4'))).toBe('message_not_found');
      expect(h.calls).toHaveLength(0);
    });

    it('tells a failed upload once, in words the portal knows, and the next request starts again', async () => {
      const big = sparse(path.join(project, 'film.mp4'), PORTAL_FILE_OPEN_CONSTANTS.MAX_FILE_BYTES + 1);
      msg('m1', { content: '', metadata: { files: [{ name: 'film.mp4', path: big }] } });
      const h = held();
      const t = tracked(h.upload);
      expect(await t.openTracked('m1', 'film.mp4')).toHaveProperty('uploading');
      h.fail(Object.assign(new Error('This account already has 50 handoffs waiting'), { code: 'quota_exceeded' }));
      const full = await t.openTracked('m1', 'film.mp4').catch((e: unknown) => e);
      expect(full).toMatchObject({ code: 'cloud_full', status: 507 });

      expect(await t.openTracked('m1', 'film.mp4')).toHaveProperty('uploading');
      expect(h.calls).toHaveLength(2);
      h.fail(Object.assign(new Error('A handoff can be at most 100 MB.'), { code: 'too_large' }));
      expect(await t.openTracked('m1', 'film.mp4').catch((e: unknown) => e)).toMatchObject({ code: 'too_large', maxBytes: PORTAL_FILE_OPEN_CONSTANTS.MAX_FILE_BYTES });

      expect(await t.openTracked('m1', 'film.mp4')).toHaveProperty('uploading');
      h.fail(new Error('upload timed out'));
      // Nobody asked for a while: the old failure is forgotten and the file is simply sent again.
      await new Promise((r) => setTimeout(r, 5));
      clock += PORTAL_FILE_OPEN_CONSTANTS.TRACKED_FAILURE_HOLD_MS + 1;
      expect(await t.openTracked('m1', 'film.mp4')).toHaveProperty('uploading');
      expect(h.calls).toHaveLength(4);
      h.fail(new Error('upload timed out'));
      expect(await code(t.openTracked('m1', 'film.mp4'))).toBe('upload_failed');
    });

    it('sends only a few files at once', async () => {
      const files = Array.from({ length: PORTAL_FILE_OPEN_CONSTANTS.TRACKED_MAX_ACTIVE + 1 }, (_, i) => ({ name: `v${i}.mp4`, path: sparse(path.join(project, `v${i}.mp4`), 1000) }));
      msg('m1', { content: '', metadata: { files } });
      const h = held();
      const t = tracked(h.upload);
      for (let i = 0; i < PORTAL_FILE_OPEN_CONSTANTS.TRACKED_MAX_ACTIVE; i++) expect(await t.openTracked('m1', `v${i}.mp4`)).toHaveProperty('uploading');
      const last = `v${PORTAL_FILE_OPEN_CONSTANTS.TRACKED_MAX_ACTIVE}.mp4`;
      const busy = await t.openTracked('m1', last).catch((e: unknown) => e);
      expect(busy).toMatchObject({ code: 'busy', status: 429 });
      h.finish(0);
      expect(await t.openTracked('m1', 'v0.mp4')).toHaveProperty('ready');
      expect(await t.openTracked('m1', last)).toHaveProperty('uploading');
    });
  });
});
