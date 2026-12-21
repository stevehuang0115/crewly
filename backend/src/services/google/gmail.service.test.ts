/**
 * Tests for GmailService — exact Gmail request shapes for search / read /
 * send over a fake fetch, the RFC 822 builder, body decoding and the
 * attachment listing.
 *
 * @module services/google/gmail.service.test
 */

import {
  GmailService,
  buildRfc822,
  base64UrlEncode,
  base64UrlDecode,
  encodeHeaderValue,
  stripHtml,
  clampMax,
} from './gmail.service.js';
import type { GoogleApiDeps } from './google-api.client.js';

const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

function response(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

/** base64url of a UTF-8 string, as Gmail returns body data. */
function b64u(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64url');
}

let fetchMock: jest.Mock;
let deps: GoogleApiDeps;
let gmail: GmailService;

beforeEach(() => {
  fetchMock = jest.fn();
  deps = {
    tokens: { getAccessToken: jest.fn().mockResolvedValue('ya29.tok'), clearCache: jest.fn() },
    fetchImpl: fetchMock as unknown as typeof fetch,
  };
  gmail = new GmailService(deps);
});

function calledUrls(): string[] {
  return fetchMock.mock.calls.map((c) => (c as [string])[0]);
}

describe('search', () => {
  it('lists with q + maxResults, then fetches metadata headers per hit', async () => {
    fetchMock
      .mockResolvedValueOnce(response(200, { messages: [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't2' }], resultSizeEstimate: 2 }))
      .mockResolvedValueOnce(response(200, {
        id: 'm1', threadId: 't1', snippet: 'hi there', labelIds: ['INBOX', 'UNREAD'],
        payload: { headers: [
          { name: 'From', value: 'Ann <ann@example.com>' },
          { name: 'To', value: 'owner@example.com' },
          { name: 'Subject', value: 'Q3 numbers' },
          { name: 'Date', value: 'Thu, 18 Sep 2026 10:00:00 +0000' },
        ] },
      }))
      .mockResolvedValueOnce(response(200, { id: 'm2', threadId: 't2', payload: { headers: [] } }));

    const hits = await gmail.search({ query: 'is:unread from:ann', max: 2 });

    expect(calledUrls()).toEqual([
      `${BASE}/messages?q=is%3Aunread+from%3Aann&maxResults=2`,
      `${BASE}/messages/m1?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`,
      `${BASE}/messages/m2?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`,
    ]);
    for (const call of fetchMock.mock.calls) {
      expect(((call as [string, RequestInit])[1].headers as Record<string, string>).Authorization).toBe('Bearer ya29.tok');
    }
    expect(hits).toEqual([
      { id: 'm1', threadId: 't1', from: 'Ann <ann@example.com>', to: 'owner@example.com', subject: 'Q3 numbers', date: 'Thu, 18 Sep 2026 10:00:00 +0000', snippet: 'hi there', labelIds: ['INBOX', 'UNREAD'] },
      { id: 'm2', threadId: 't2', from: '', to: '', subject: '', date: '', snippet: '', labelIds: [] },
    ]);
  });

  it('uses the default cap of 20 and returns [] with no second round-trip on no hits', async () => {
    fetchMock.mockResolvedValueOnce(response(200, { resultSizeEstimate: 0 }));
    await expect(gmail.search({ query: 'nothing' })).resolves.toEqual([]);
    expect(calledUrls()).toEqual([`${BASE}/messages?q=nothing&maxResults=20`]);
  });

  it('clamps max into [1, 100]', async () => {
    fetchMock.mockResolvedValue(response(200, {}));
    await gmail.search({ query: 'a', max: 500 });
    await gmail.search({ query: 'a', max: 0 });
    await gmail.search({ query: 'a', max: Number.NaN });
    expect(calledUrls()).toEqual([
      `${BASE}/messages?q=a&maxResults=100`,
      `${BASE}/messages?q=a&maxResults=1`,
      `${BASE}/messages?q=a&maxResults=20`,
    ]);
  });
});

describe('getAttachment', () => {
  it('calls messages.attachments.get and decodes the base64url payload byte for byte', async () => {
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0xff, 0xfe, 0x00, 0x7f]);
    fetchMock.mockResolvedValueOnce(response(200, { size: bytes.length, data: bytes.toString('base64url') }));
    const att = await gmail.getAttachment('m 1', 'AT/T1');
    expect(calledUrls()).toEqual([`${BASE}/messages/m%201/attachments/AT%2FT1`]);
    expect(att).toEqual({ messageId: 'm 1', attachmentId: 'AT/T1', size: 8, dataBase64: bytes.toString('base64') });
  });

  it('rejects missing ids with 400 and an over-25MB attachment with 413', async () => {
    await expect(gmail.getAttachment('', 'A')).rejects.toMatchObject({ status: 400 });
    await expect(gmail.getAttachment('m', ' ')).rejects.toMatchObject({ status: 400 });
    fetchMock.mockResolvedValueOnce(response(200, { size: 26 * 1024 * 1024, data: '' }));
    await expect(gmail.getAttachment('m', 'A')).rejects.toMatchObject({ status: 413 });
  });
});

describe('read', () => {
  it('fetches format=full, prefers the text/plain part and lists attachments without downloading them', async () => {
    fetchMock.mockResolvedValueOnce(response(200, {
      id: 'm1', threadId: 't1', snippet: 'snip', labelIds: ['INBOX'],
      payload: {
        mimeType: 'multipart/mixed',
        headers: [
          { name: 'From', value: 'ann@example.com' },
          { name: 'To', value: 'owner@example.com' },
          { name: 'Cc', value: 'bob@example.com' },
          { name: 'Subject', value: '你好' },
          { name: 'Date', value: 'D' },
          { name: 'Message-Id', value: '<abc@mail.example.com>' },
        ],
        parts: [
          {
            mimeType: 'multipart/alternative',
            parts: [
              { mimeType: 'text/html', body: { data: b64u('<p>Hello <b>world</b></p>') } },
              { mimeType: 'text/plain', body: { data: b64u('Hello world\n— Ann') } },
            ],
          },
          { mimeType: 'application/pdf', filename: 'deck.pdf', body: { attachmentId: 'ATT1', size: 12345 } },
        ],
      },
    }));

    const msg = await gmail.read('m1');

    expect(calledUrls()).toEqual([`${BASE}/messages/m1?format=full`]);
    expect(msg).toEqual({
      id: 'm1', threadId: 't1', from: 'ann@example.com', to: 'owner@example.com', cc: 'bob@example.com',
      subject: '你好', date: 'D', messageId: '<abc@mail.example.com>', snippet: 'snip',
      body: 'Hello world\n— Ann', bodyType: 'text',
      attachments: [{ filename: 'deck.pdf', mimeType: 'application/pdf', size: 12345, attachmentId: 'ATT1' }],
      labelIds: ['INBOX'],
    });
  });

  it('falls back to stripped text/html when there is no text/plain part', async () => {
    fetchMock.mockResolvedValueOnce(response(200, {
      id: 'm2', threadId: 't2',
      payload: { mimeType: 'text/html', headers: [], body: { data: b64u('<div>Line one<br>Line &amp; two</div><style>p{}</style>') } },
    }));
    const msg = await gmail.read('m2');
    expect(msg.bodyType).toBe('html');
    expect(msg.body).toBe('Line one\nLine & two');
    expect(msg.attachments).toEqual([]);
  });

  it('reports bodyType none for a message with no inline text and rejects an empty id', async () => {
    fetchMock.mockResolvedValueOnce(response(200, { id: 'm3', threadId: 't3', payload: { headers: [] } }));
    await expect(gmail.read('m3')).resolves.toMatchObject({ body: '', bodyType: 'none' });
    await expect(gmail.read('')).rejects.toMatchObject({ status: 400, code: 'validation' });
  });

  it('surfaces a Gmail 404 as 404', async () => {
    fetchMock.mockResolvedValueOnce(response(404, { error: { message: 'Requested entity was not found.' } }));
    await expect(gmail.read('nope')).rejects.toMatchObject({ status: 404, code: 'google_error' });
  });
});

describe('send', () => {
  it('POSTs messages.send with a base64url RFC 822 raw and the threadId when replying', async () => {
    fetchMock.mockResolvedValueOnce(response(200, { id: 's1', threadId: 't1', labelIds: ['SENT'] }));

    const result = await gmail.send({
      to: 'ann@example.com',
      cc: 'bob@example.com',
      subject: 'Re: Q3 numbers',
      text: 'Looks good.\nThanks!',
      threadId: 't1',
      inReplyTo: '<abc@mail.example.com>',
    });

    expect(result).toEqual({ id: 's1', threadId: 't1', labelIds: ['SENT'] });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/messages/send`);
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body as string) as { raw: string; threadId?: string };
    expect(body.threadId).toBe('t1');
    expect(body.raw).toMatch(/^[A-Za-z0-9_-]+$/);
    const raw = base64UrlDecode(body.raw);
    expect(raw.startsWith(
      'To: ann@example.com\r\n' +
      'Cc: bob@example.com\r\n' +
      'Subject: Re: Q3 numbers\r\n' +
      'In-Reply-To: <abc@mail.example.com>\r\n' +
      'References: <abc@mail.example.com>\r\n' +
      'MIME-Version: 1.0\r\n' +
      'Content-Type: multipart/alternative; boundary="crewly_alt_',
    )).toBe(true);
    const [plain, html] = mimeParts(raw);
    expect(plain.content.toString()).toBe('Looks good.\nThanks!');
    expect(html.content.toString()).toContain('Looks good.<br>Thanks!');
  });

  it('omits threadId/Cc/In-Reply-To when not given', async () => {
    fetchMock.mockResolvedValueOnce(response(200, { id: 's2', threadId: 't2' }));
    await gmail.send({ to: 'a@b.c', subject: 'Hi', text: 'x' });
    const body = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string) as { raw: string; threadId?: string };
    expect(body.threadId).toBeUndefined();
    const raw = base64UrlDecode(body.raw);
    expect(raw).not.toMatch(/^Cc:/m);
    expect(raw).not.toMatch(/^In-Reply-To:/m);
    expect(raw.startsWith('To: a@b.c\r\nSubject: Hi\r\n')).toBe(true);
  });

  it('refuses to send without to/subject and never calls Gmail', async () => {
    await expect(gmail.send({ to: '', subject: 'Hi', text: 'x' })).rejects.toMatchObject({ status: 400, code: 'validation' });
    await expect(gmail.send({ to: 'a@b.c', subject: '  ', text: 'x' })).rejects.toMatchObject({ status: 400, code: 'validation' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('buildRfc822 / encoding helpers', () => {
  it('encodes a non-ASCII subject as an RFC 2047 UTF-8 encoded-word and leaves ASCII alone', () => {
    expect(encodeHeaderValue('Plain subject')).toBe('Plain subject');
    expect(encodeHeaderValue('第三季度数据')).toBe(`=?UTF-8?B?${Buffer.from('第三季度数据', 'utf8').toString('base64')}?=`);
    expect(buildRfc822({ to: 'a@b.c', subject: '第三季度数据', text: '' })).toContain('Subject: =?UTF-8?B?');
  });

  it('wraps each base64 body at 76 columns with CRLF', () => {
    const raw = buildRfc822({ to: 'a@b.c', subject: 'long', text: 'x'.repeat(200) });
    expect(raw.split('\r\n').length).toBeGreaterThan(5);
    for (const line of raw.split('\r\n')) expect(line.length).toBeLessThanOrEqual(76 + 40);
    const [plain] = mimeParts(raw);
    expect(plain.headers).toContain('text/plain');
    const encoded = plain.rawBody.split('\r\n');
    expect(encoded.length).toBeGreaterThan(1);
    for (const line of encoded.slice(0, -1)) expect(line.length).toBe(76);
    expect(plain.content.toString()).toBe('x'.repeat(200));
  });

  it('round-trips base64url', () => {
    expect(base64UrlDecode(base64UrlEncode('héllo ✓'))).toBe('héllo ✓');
    expect(base64UrlEncode('>>>???')).not.toMatch(/[+/=]/);
  });

  it('stripHtml turns blocks into lines and unescapes entities', () => {
    expect(stripHtml('<p>a&nbsp;b</p><p>c &lt;d&gt;</p><script>x()</script>')).toBe('a b\nc <d>');
  });

  it('clampMax defaults and clamps', () => {
    expect(clampMax(undefined, 20, 100)).toBe(20);
    expect(clampMax(7.9, 20, 100)).toBe(7);
    expect(clampMax(-3, 20, 100)).toBe(1);
    expect(clampMax(1e9, 20, 100)).toBe(100);
  });
});

describe('getDraft / getThread (CREW-257)', () => {
  it('getDraft reads the draft as it is now: headers and decoded body', async () => {
    fetchMock.mockResolvedValueOnce(
      response(200, {
        id: 'r1',
        message: {
          id: 'm1',
          threadId: 't1',
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'To', value: 'a@b.c' },
              { name: 'Subject', value: 'Hi' },
            ],
            body: { data: b64u('Hello there') },
          },
        },
      }),
    );
    const d = await gmail.getDraft('r1');
    expect(calledUrls()[0]).toContain(`${BASE}/drafts/r1`);
    expect(d).toMatchObject({ draftId: 'r1', threadId: 't1', to: 'a@b.c', subject: 'Hi', body: 'Hello there', bcc: '', html: '', attachments: [] });
  });

  it('getDraft returns Bcc, From, the html body and attachment names + sizes', async () => {
    fetchMock.mockResolvedValueOnce(
      response(200, {
        id: 'r1',
        message: {
          id: 'm1',
          threadId: 't1',
          payload: {
            mimeType: 'multipart/mixed',
            headers: [{ name: 'From', value: 'me@x.y' }, { name: 'Bcc', value: 'hidden@x.y' }],
            parts: [
              { mimeType: 'text/plain', body: { data: b64u('plain') } },
              { mimeType: 'text/html', body: { data: b64u('<p>html</p>') } },
              { mimeType: 'application/pdf', filename: 'q.pdf', body: { attachmentId: 'a1', size: 42 } },
            ],
          },
        },
      }),
    );
    expect(await gmail.getDraft('r1')).toMatchObject({ from: 'me@x.y', bcc: 'hidden@x.y', body: 'plain', html: '<p>html</p>', attachments: [{ filename: 'q.pdf', size: 42 }] });
  });

  it('deleteDraft DELETEs the draft; listHistoryAdded pages and collects messageAdded; 404 propagates', async () => {
    fetchMock.mockResolvedValueOnce(response(200, {}));
    await gmail.deleteDraft('r1');
    expect(fetchMock.mock.calls[0][1].method).toBe('DELETE');

    fetchMock
      .mockResolvedValueOnce(response(200, { history: [{ messagesAdded: [{ message: { id: 'a', threadId: 't' } }] }], historyId: '5', nextPageToken: 'p2' }))
      .mockResolvedValueOnce(response(200, { history: [{ messagesAdded: [{ message: { id: 'b', threadId: 't' } }] }], historyId: '9' }));
    expect(await gmail.listHistoryAdded('1')).toEqual({ historyId: '9', added: [{ id: 'a', threadId: 't' }, { id: 'b', threadId: 't' }] });
    expect(calledUrls()[1]).toContain('startHistoryId=1');
    expect(calledUrls()[1]).toContain('historyTypes=messageAdded');

    fetchMock.mockResolvedValueOnce(response(404, { error: { message: 'too old' } }));
    await expect(gmail.listHistoryAdded('1')).rejects.toMatchObject({ status: 404 });
  });

  it('getThread lists messages with sender and labels', async () => {
    fetchMock.mockResolvedValueOnce(
      response(200, {
        messages: [
          { id: 'm1', threadId: 't1', labelIds: ['SENT'], snippet: 's', payload: { headers: [{ name: 'From', value: 'me@x.y' }] } },
          { id: 'm2', threadId: 't1', labelIds: ['INBOX'], snippet: 'reply', payload: { headers: [{ name: 'From', value: 'them@x.y' }] } },
        ],
      }),
    );
    const msgs = await gmail.getThread('t1');
    expect(calledUrls()[0]).toContain(`${BASE}/threads/t1`);
    expect(msgs.map((m) => [m.id, m.from, m.labelIds[0]])).toEqual([
      ['m1', 'me@x.y', 'SENT'],
      ['m2', 'them@x.y', 'INBOX'],
    ]);
  });

  it('rejects an empty id', async () => {
    await expect(gmail.getDraft(' ')).rejects.toThrow('draft id is required');
    await expect(gmail.getThread('')).rejects.toThrow('thread id is required');
  });
});

/** Split a multipart message into its parts (headers + decoded bytes). */
function mimeParts(raw: string): Array<{ headers: string; content: Buffer; rawBody: string }> {
  const boundary = /boundary="([^"]+)"/.exec(raw)![1];
  const segments = raw.split(`--${boundary}`);
  expect(segments[segments.length - 1]).toBe('--');
  return segments.slice(1, -1).map((segment) => {
    const [headers, ...rest] = segment.slice(2, -2).split('\r\n\r\n');
    const rawBody = rest.join('\r\n\r\n');
    return { headers, content: Buffer.from(rawBody, 'base64'), rawBody };
  });
}

describe('attachments (CREW-1376)', () => {
  const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 255, 13, 10, 128]);
  const files = [
    { filename: 'contract.pdf', mimeType: 'application/pdf', content: pdf },
    { filename: 'rows.csv', mimeType: 'text/csv', content: Buffer.from('a,b\n'.repeat(100)) },
  ];
  const mail = { to: 'a@b.c', subject: 'Files', text: 'Both attached.' };
  const withFiles = { ...mail, attachments: files };
  /** The mail with one file of the given name. */
  const named = (filename: string, mimeType: string) => ({ ...mail, attachments: [{ filename, mimeType, content: pdf }] });

  it('builds multipart/mixed: the text, then each file with its name, type and exact bytes', () => {
    const raw = buildRfc822(withFiles);
    expect(raw).toMatch(/\r\nMIME-Version: 1\.0\r\nContent-Type: multipart\/mixed; boundary="crewly_[0-9a-f]{32}"\r\n\r\n/);
    const parts = mimeParts(raw);
    expect(parts).toHaveLength(3);
    expect(parts[0].headers).toMatch(/^Content-Type: multipart\/alternative; boundary="crewly_alt_[0-9a-f]{32}"/);
    const [plain, html] = mimeParts(parts[0].headers + '\r\n\r\n' + parts[0].rawBody);
    expect(plain.content.toString()).toBe('Both attached.');
    expect(html.content.toString()).toContain('Both attached.');
    expect(parts[1].headers).toBe(
      'Content-Type: application/pdf; name="contract.pdf"\r\nContent-Disposition: attachment; filename="contract.pdf"\r\nContent-Transfer-Encoding: base64',
    );
    expect(parts[1].content.equals(pdf)).toBe(true);
    expect(parts[2].headers).toContain('Content-Type: text/csv; name="rows.csv"');
    expect(parts[2].content.equals(files[1].content)).toBe(true);
    for (const line of raw.split('\r\n')) expect(line.length).toBeLessThanOrEqual(998);
  });

  it('round-trips a non-ASCII file name (RFC 2231 filename*, RFC 2047 name)', () => {
    const filename = "报价单 (最终版) '2026'.pdf";
    const [, part] = mimeParts(buildRfc822(named(filename, 'application/pdf')));
    // eslint-disable-next-line no-control-regex
    expect(part.headers).toMatch(/^[\x00-\x7f]*$/);
    const extended = /filename\*=UTF-8''(\S+)/.exec(part.headers)![1];
    expect(extended).not.toMatch(/['()*]/);
    expect(decodeURIComponent(extended)).toBe(filename);
    const word = /name="=\?UTF-8\?B\?([^?]+)\?="/.exec(part.headers)![1];
    expect(Buffer.from(word, 'base64').toString('utf8')).toBe(filename);
  });

  it('escapes quotes and backslashes in an ASCII file name', () => {
    const [, part] = mimeParts(buildRfc822(named('a "b" \\c.txt', 'text/plain')));
    expect(part.headers).toContain('filename="a \\"b\\" \\\\c.txt"');
  });

  it('uploads a draft with files as multipart/related to the upload endpoint, keeping the thread', async () => {
    fetchMock.mockResolvedValueOnce(response(200, { id: 'r1', message: { id: 'm1', threadId: 't1' } }));
    const threaded = { ...withFiles, threadId: 't1' };
    await gmail.createDraft(threaded);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gmail.googleapis.com/upload/gmail/v1/users/me/drafts?uploadType=multipart');
    const contentType = (init.headers as Record<string, string>)['Content-Type'];
    const boundary = /^multipart\/related; boundary=(crewly_upload_[0-9a-f]{32})$/.exec(contentType)![1];
    const body = init.body as string;
    expect(body).toContain(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{"message":{"threadId":"t1"}}\r\n`);
    expect(body).toContain(`--${boundary}\r\nContent-Type: message/rfc822\r\n\r\nTo: a@b.c\r\n`);
    expect(body).toContain('filename="contract.pdf"');
    expect(body.endsWith(`--${boundary}--`)).toBe(true);
  });

  it('uploads an owner send with files to the messages/send upload endpoint', async () => {
    fetchMock.mockResolvedValueOnce(response(200, { id: 's1', threadId: 't1' }));
    await gmail.send(withFiles);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart');
    expect(init.body as string).toContain('filename="rows.csv"');
  });

  it('getDraft lists a named part Gmail returned inline, so the card cannot miss a file', async () => {
    fetchMock.mockResolvedValueOnce(response(200, {
      id: 'r1',
      message: { id: 'm1', threadId: 't1', payload: { mimeType: 'multipart/mixed', parts: [
        { mimeType: 'text/plain', body: { data: b64u('hi') } },
        { mimeType: 'application/pdf', filename: 'big.pdf', body: { attachmentId: 'a1', size: 42 } },
        { mimeType: 'text/plain', filename: 'tiny.txt', body: { size: 0 } },
      ] } },
    }));
    expect((await gmail.getDraft('r1')).attachments).toEqual([{ filename: 'big.pdf', size: 42 }, { filename: 'tiny.txt', size: 0 }]);
  });
});

describe('text + HTML body (odd line breaks fix)', () => {
  const mail = { to: 'a@b.c', subject: 'Hi', text: 'Hello' };
  /** Decoded text and HTML of a message without attachments. */
  const bodies = (text: string) => {
    const [plain, html] = mimeParts(buildRfc822({ ...mail, text }));
    return { plain: plain.content.toString('utf8'), html: html.content.toString('utf8'), headers: [plain.headers, html.headers] };
  };

  it.each([
    ['See <https://x.io/a> now', 'href="https://x.io/a"'],
    ['请看https://x.io/a。谢谢', 'href="https://x.io/a"'],
    ['https://x.io/a，然后回复', 'href="https://x.io/a"'],
    ['https://x.io/a,然后回复', 'href="https://x.io/a"'],
    ['（https://x.io/a）', 'href="https://x.io/a"'],
    ['“https://x.io/a”', 'href="https://x.io/a"'],
    ['看https://x.io/a……好', 'href="https://x.io/a"'],
    ['https://x.io/a——谢谢', 'href="https://x.io/a"'],
    ['Go to https://x.io/a?b=1&c=2.', 'href="https://x.io/a?b=1&amp;c=2"'],
  ])('ends a link at the right place: %s', (text, href) => {
    const { html } = bodies(text);
    expect(html).toContain(href);
    expect(html).not.toMatch(/href="[^"]*(&gt|&lt|[\u3000-\u9fff\uff00-\uffef])/);
  });

  it('builds multipart/alternative with the text first and the HTML last', () => {
    const { headers } = bodies('Hello');
    expect(headers[0]).toContain('Content-Type: text/plain; charset="UTF-8"');
    expect(headers[1]).toContain('Content-Type: text/html; charset="UTF-8"');
    expect(buildRfc822(mail)).toMatch(/\r\nMIME-Version: 1\.0\r\nContent-Type: multipart\/alternative; boundary="crewly_alt_[0-9a-f]{32}"\r\n\r\n/);
  });

  it('escapes < > & and quotes in the HTML, and leaves the text as written', () => {
    const { plain, html } = bodies('a <b> & "c" \'d\'');
    expect(plain).toBe('a <b> & "c" \'d\'');
    expect(html).toContain('a &lt;b&gt; &amp; &quot;c&quot; &#39;d&#39;');
    expect(html).not.toContain('<b>');
  });

  it('keeps paragraphs and single line breaks', () => {
    const { html } = bodies('One\nstill one\n\nTwo');
    expect(html.match(/<p /g)).toHaveLength(2);
    expect(html).toContain('One<br>still one</p>');
    expect(html).toContain('>Two</p>');
  });

  it('adds no line breaks inside a long paragraph', () => {
    const long = 'word '.repeat(80).trim();
    const { plain, html } = bodies(long);
    expect(plain).toBe(long);
    expect(html).toContain(long);
    expect(html).not.toContain('<br>');
  });

  it('makes links clickable without swallowing trailing punctuation or markup', () => {
    const { html } = bodies('See https://x.io/a?b=1&c=2. Done');
    expect(html).toContain('<a href="https://x.io/a?b=1&amp;c=2">https://x.io/a?b=1&amp;c=2</a>. Done');
    expect(bodies('(https://x.io/a)').html).toContain('<a href="https://x.io/a">https://x.io/a</a>)');
  });

  it('round-trips Chinese text in both parts', () => {
    const text = '你好，这是一封测试邮件。\n\n第二段 ✓';
    const { plain, html } = bodies(text);
    expect(plain).toBe(text);
    expect(html).toContain('你好，这是一封测试邮件。');
    expect(html).toContain('第二段 ✓');
  });

  it('survives an empty body', () => {
    const { plain, html } = bodies('');
    expect(plain).toBe('');
    expect(html).toBe('<div dir="auto"></div>');
  });

  it('nests the alternative inside multipart/mixed when there are attachments', () => {
    const raw = buildRfc822({ ...mail, text: 'Body <x>', attachments: [{ filename: 'a.txt', mimeType: 'text/plain', content: Buffer.from('hi') }] });
    expect(raw).toMatch(/Content-Type: multipart\/mixed; boundary="crewly_[0-9a-f]{32}"/);
    const [alt, file] = mimeParts(raw);
    expect(alt.headers).toContain('multipart/alternative');
    expect(file.content.toString()).toBe('hi');
    const [plain, html] = mimeParts(`${alt.headers}\r\n\r\n${alt.rawBody}`);
    expect(plain.content.toString()).toBe('Body <x>');
    expect(html.content.toString()).toContain('Body &lt;x&gt;');
  });

  it('keeps the reply threading headers', () => {
    const raw = buildRfc822({ ...mail, inReplyTo: '<m@x>' });
    expect(raw).toContain('In-Reply-To: <m@x>\r\nReferences: <m@x>\r\nMIME-Version: 1.0');
  });
});

describe('updateDraft', () => {
  it('PUTs the new message onto the same draft id, keeping the thread', async () => {
    fetchMock.mockResolvedValueOnce(response(200, { id: 'r1', message: { id: 'm2', threadId: 't1' } }));
    const out = await gmail.updateDraft('r1', { to: 'a@b.c', subject: 'Hi', text: 'new text', threadId: 't1' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/drafts/r1`);
    expect(init.method).toBe('PUT');
    const body = JSON.parse(init.body as string);
    expect(body.id).toBe('r1');
    expect(body.message.threadId).toBe('t1');
    expect(base64UrlDecode(body.message.raw)).toContain('multipart/alternative');
    expect(out).toMatchObject({ draftId: 'r1', threadId: 't1' });
  });

  it('with files, PUTs to the upload endpoint of that draft', async () => {
    fetchMock.mockResolvedValueOnce(response(200, { id: 'r1', message: { id: 'm2', threadId: 't1' } }));
    await gmail.updateDraft('r1', { to: 'a@b.c', subject: 'Files', text: 'Both attached.', attachments: [{ filename: 'contract.pdf', mimeType: 'application/pdf', content: Buffer.from('%PDF-1.4 x') }] });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gmail.googleapis.com/upload/gmail/v1/users/me/drafts/r1?uploadType=multipart');
    expect(init.method).toBe('PUT');
    expect(init.body as string).toContain('filename="contract.pdf"');
  });

  it('refuses without a draft id and calls nothing', async () => {
    await expect(gmail.updateDraft('', { to: 'a@b.c', subject: 'Hi', text: 'x' })).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
