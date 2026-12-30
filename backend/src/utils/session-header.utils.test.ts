import { describe, it, expect, jest } from '@jest/globals';
import type { Request, Response } from 'express';
import http from 'http';
import express from 'express';
import { decodeSessionHeader, encodeSessionHeader, sessionHeaderMiddleware } from './session-header.utils.js';

const NAME = '王律师增长团队-lead-4c55a743';
/** What Node hands a server that received the name as raw UTF-8 bytes (curl). */
const rawUtf8 = (s: string): string => Buffer.from(s, 'utf8').toString('latin1');

describe('session header', () => {
	it('leaves ASCII names alone and percent-encodes the rest', () => {
		expect(encodeSessionHeader('crewly-orc')).toBe('crewly-orc');
		expect(encodeSessionHeader(NAME)).toMatch(/^pct:%E7%8E%8B/);
	});

	it.each([NAME, 'José-lead-1', 'José-lead-1'.normalize('NFD'), 'José'])('round-trips %s', (name) => {
		expect(decodeSessionHeader(encodeSessionHeader(name))).toBe(name);
		expect(decodeSessionHeader(rawUtf8(name))).toBe(name);
	});

	it.each(['crewly-orc', 'pct:a%0Ab', 'pct:%E2%80%AEabc', 'pct:%', 'pct:a%20b', 'é', rawUtf8('a\u200Bb')])(
		'returns %j unchanged when it does not decode to a valid name',
		(value) => {
			expect(decodeSessionHeader(value)).toBe(value);
		},
	);

	it('rewrites both session headers and calls next', () => {
		const req = { headers: { 'x-agent-session': rawUtf8(NAME), 'x-crewly-agent-session': encodeSessionHeader(NAME) } } as unknown as Request;
		const next = jest.fn();
		sessionHeaderMiddleware(req, {} as Response, next);
		expect(req.headers['x-agent-session']).toBe(NAME);
		expect(req.headers['x-crewly-agent-session']).toBe(NAME);
		expect(next).toHaveBeenCalled();
	});

	it('lets a Node client send the encoded name over a real socket', async () => {
		const app = express();
		app.use(sessionHeaderMiddleware);
		app.get('/', (req, res) => res.json({ session: req.headers['x-agent-session'] }));
		const server = app.listen(0, '127.0.0.1');
		await new Promise((r) => server.once('listening', r));
		const { port } = server.address() as { port: number };
		const body = await new Promise<string>((resolve, reject) => {
			http.get({ host: '127.0.0.1', port, path: '/', headers: { 'X-Agent-Session': encodeSessionHeader(NAME) } }, (res) => {
				let data = '';
				res.on('data', (c) => (data += c));
				res.on('end', () => resolve(data));
			}).on('error', reject);
		});
		server.close();
		expect(JSON.parse(body)).toEqual({ session: NAME });
	});
});
