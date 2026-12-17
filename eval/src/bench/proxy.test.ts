import { connect } from 'node:net';
import { request } from 'node:http';
import { describe, expect, it } from 'vitest';
import { isAllowedTarget, startModelProxy } from './proxy.js';

/** @returns the first line the proxy answers to a CONNECT. */
function tunnel(port: number, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`));
    socket.once('data', (data) => {
      resolve(data.toString().split('\r\n')[0] ?? '');
      socket.destroy();
    });
    socket.on('error', reject);
  });
}

describe('isAllowedTarget', () => {
  it.each(['api.anthropic.com:443', 'claude.ai:443', 'platform.claude.com:443'])('allows %s', (target) => {
    expect(isAllowedTarget(target)).toBe(true);
  });

  it.each(['example.com:443', 'anthropic.com.evil.test:443', 'evilanthropic.com:443', 'api.anthropic.com:80'])(
    'refuses %s',
    (target) => {
      expect(isAllowedTarget(target)).toBe(false);
    }
  );
});

describe('startModelProxy', () => {
  it('refuses other hosts and plain requests, and records them', async () => {
    const proxy = await startModelProxy();
    try {
      expect(await tunnel(proxy.port, 'example.com:443')).toContain('403');
      expect(proxy.refused).toEqual(['example.com:443']);
      const status = await new Promise((resolve, reject) => {
        request({ host: '127.0.0.1', port: proxy.port, path: 'http://example.com/' }, (res) => {
          res.resume();
          resolve(res.statusCode);
        })
          .on('error', reject)
          .end();
      });
      expect(status).toBe(403);
    } finally {
      await proxy.close();
    }
  });
});
