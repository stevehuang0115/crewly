/**
 * A large video end to end on one machine: the opener finds it through the
 * message, the real handoff service streams it from disk to a stand-in for
 * Cloud's storage (an HTTP server that takes the PUT and serves Range
 * requests, as Spaces does), and the portal's poll sees the progress.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { FileHandoffService, type HandoffApi } from '../file-handoff/file-handoff.service.js';
import { MessageFileOpener, type TrackedOpen } from './message-file-open.js';

const MB = 1024 * 1024;
const SIZE = 120 * MB;

describe('opening a 120 MB video from the portal (real stream, stand-in storage)', () => {
  let root: string;
  let server: http.Server;
  let base: string;
  let stored: string;
  const records = new Map<string, { body: Record<string, unknown>; completed: boolean }>();
  /** Bytes the storage has taken so far */
  let received = 0;

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mfo-large-')));
    stored = path.join(root, 'storage.bin');
    server = http.createServer((req, res) => {
      if (req.method === 'PUT') {
        const out = fs.createWriteStream(stored);
        req.on('data', (chunk: Buffer) => {
          received += chunk.length;
        });
        req.pipe(out);
        out.on('finish', () => {
          const ok = Number(req.headers['content-length']) === fs.statSync(stored).size;
          res.writeHead(ok ? 200 : 400).end();
        });
        return;
      }
      // GET with an optional single Range, like object storage.
      const total = fs.statSync(stored).size;
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
      if (!m) {
        res.writeHead(200, { 'Content-Length': total, 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4' });
        fs.createReadStream(stored).pipe(res);
        return;
      }
      const start = m[1] ? Number(m[1]) : total - Number(m[2]);
      const end = m[1] && m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
      if (start >= total || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` }).end();
        return;
      }
      res.writeHead(206, { 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${total}`, 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4' });
      fs.createReadStream(stored, { start, end }).pipe(res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('streams it to storage with progress, and the stored copy answers Range requests with the same bytes', async () => {
    // A 120 MB file with recognisable bytes at the start, the middle and the end.
    const project = path.join(root, 'project');
    fs.mkdirSync(project, { recursive: true });
    const video = path.join(project, 'render.mp4');
    const head = crypto.randomBytes(4096);
    const mid = crypto.randomBytes(4096);
    const tail = crypto.randomBytes(4096);
    const fd = fs.openSync(video, 'w');
    fs.ftruncateSync(fd, SIZE);
    fs.writeSync(fd, head, 0, head.length, 0);
    fs.writeSync(fd, mid, 0, mid.length, 60 * MB);
    fs.writeSync(fd, tail, 0, tail.length, SIZE - tail.length);
    fs.closeSync(fd);

    const api: HandoffApi = {
      request: async <T>(method: string, p: string, opts?: { body?: unknown }): Promise<T> => {
        if (method === 'POST' && p === '/handoffs') {
          records.set('hf_test', { body: opts?.body as Record<string, unknown>, completed: false });
          return { handoffId: 'hf_test', upload: { url: `${base}/put/hf_test`, headers: { 'Content-Type': 'video/mp4' } } } as T;
        }
        if (method === 'POST' && p === '/handoffs/hf_test/complete') {
          records.get('hf_test')!.completed = fs.statSync(stored).size === SIZE;
          return {} as T;
        }
        throw new Error(`unexpected ${method} ${p}`);
      },
    };
    const handoff = new FileHandoffService({ api: () => api, crewlyHomes: () => [path.join(root, 'home')] });
    const opener = new MessageFileOpener({
      getSources: () => ({ content: 'Shared render.mp4', metadata: { files: [{ name: 'render.mp4', path: video }] }, attachments: [] }),
      upload: (file, size, opts) => handoff.uploadFile(file, size, undefined, opts),
      slackFilesDir: () => path.join(root, 'slack'),
      attachmentsDir: () => path.join(root, 'att'),
      crewlyHomes: () => [path.join(root, 'home')],
      projectDirs: async () => [project],
      tempDirs: () => [],
      trackedWaitMs: 5,
    });

    const seen: number[] = [];
    let furthestAhead = 0;
    let state: TrackedOpen = await opener.openTracked('m1', 'render.mp4');
    const deadline = Date.now() + 60_000;
    while ('uploading' in state) {
      expect(state.uploading).toMatchObject({ status: 'uploading', fileName: 'render.mp4', mimeType: 'video/mp4', sizeBytes: SIZE });
      seen.push(state.uploading.sentBytes);
      furthestAhead = Math.max(furthestAhead, state.uploading.sentBytes - received);
      if (Date.now() > deadline) throw new Error('the upload did not finish');
      state = await opener.openTracked('m1', 'render.mp4');
    }
    expect(state.ready).toMatchObject({ handoffId: 'hf_test', fileName: 'render.mp4', mimeType: 'video/mp4', sizeBytes: SIZE });
    // An hour, not 15 minutes: long enough to watch a long video.
    expect(records.get('hf_test')).toEqual({ body: { fileName: 'render.mp4', sizeBytes: SIZE, contentType: 'video/mp4', ttlMinutes: 60 }, completed: true });
    // Progress was reported and only ever grew.
    expect(seen.length).toBeGreaterThan(0);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
    expect(seen[seen.length - 1]).toBeGreaterThan(0);
    // Streamed, not read into memory: what was read from disk never ran far ahead of what the storage had taken.
    expect(furthestAhead).toBeLessThan(32 * MB);
    expect(received).toBe(SIZE);

    // What a <video> does: a ranged read from the start, a seek to the middle, the tail.
    const range = async (value: string): Promise<{ status: number; contentRange: string | null; bytes: Buffer }> => {
      const res = await fetch(`${base}/get/hf_test`, { headers: { Range: value } });
      return { status: res.status, contentRange: res.headers.get('content-range'), bytes: Buffer.from(await res.arrayBuffer()) };
    };
    const first = await range('bytes=0-4095');
    expect(first.status).toBe(206);
    expect(first.contentRange).toBe(`bytes 0-4095/${SIZE}`);
    expect(first.bytes.equals(head)).toBe(true);
    const seek = await range(`bytes=${60 * MB}-${60 * MB + 4095}`);
    expect(seek.status).toBe(206);
    expect(seek.bytes.equals(mid)).toBe(true);
    const end = await range('bytes=-4096');
    expect(end.status).toBe(206);
    expect(end.contentRange).toBe(`bytes ${SIZE - 4096}-${SIZE - 1}/${SIZE}`);
    expect(end.bytes.equals(tail)).toBe(true);
    expect((await range(`bytes=${SIZE}-`)).status).toBe(416);
  }, 120_000);
});
