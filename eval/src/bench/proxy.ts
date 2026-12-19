/**
 * The only way out of the sandbox: an HTTPS proxy, run by the bench itself,
 * that connects to the model provider's hosts and refuses everything else.
 */

import { createServer } from 'node:http';
import { connect, type Socket } from 'node:net';

const ALLOWED_HOSTS = /(^|\.)(anthropic\.com|claude\.ai|claude\.com)$/i;
const TLS_PORT = 443;

/** A running proxy. */
export interface ModelProxy {
  port: number;
  /** Hosts that were asked for and refused. */
  refused: string[];
  close(): Promise<void>;
}

/**
 * @param target - `host:port` of a CONNECT request
 * @returns Whether the proxy connects there
 */
export function isAllowedTarget(target: string): boolean {
  const [host = '', port = ''] = target.split(':');
  return Number(port) === TLS_PORT && ALLOWED_HOSTS.test(host);
}

/**
 * Start the proxy on a free localhost port.
 *
 * @returns The running proxy
 */
export async function startModelProxy(): Promise<ModelProxy> {
  const refused: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((_req, res) => {
    res.writeHead(403).end();
  });
  server.on('connect', (req, client: Socket, head: Buffer) => {
    const target = req.url ?? '';
    client.on('error', () => client.destroy());
    if (!isAllowedTarget(target)) {
      refused.push(target);
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const [host, port] = target.split(':');
    const upstream = connect(Number(port), host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    sockets.add(client).add(upstream);
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('The proxy has no port');
  return {
    port: address.port,
    refused,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
