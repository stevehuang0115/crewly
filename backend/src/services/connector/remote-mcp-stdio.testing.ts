/**
 * A tiny MCP server that talks over stdio, for tests: a real program
 * started with a real `spawn`, so what is tested is what runs.
 *
 * Start it as `node <script> [--mode=<mode>] [anything…]`:
 * - no mode: answers `initialize`, `tools/list` (tools `argv`, `env`, `pid`,
 *   `crash`) and `tools/call`:
 *   `argv` → its own arguments, `env` → `{ names, value }` for
 *   `arguments.name`, `pid` → its process id, `crash` → exits with code 3;
 * - `--mode=silent`: reads and never answers;
 * - `--mode=die`: writes `bad key <FAKE_KEY>` to stderr and exits with code 2;
 * - `--mode=banner`: prints a line that is not JSON before answering.
 *
 * @module services/connector/remote-mcp-stdio.testing
 */

import * as fs from 'fs/promises';
import * as path from 'path';

const SCRIPT = String.raw`
const args = process.argv.slice(2);
const mode = (args.find((a) => a.startsWith('--mode=')) || '--mode=ok').slice(7);
if (mode === 'die') { process.stderr.write('starting\nbad key ' + (process.env.FAKE_KEY || '') + '\n'); process.exit(2); }
if (mode === 'banner') process.stdout.write('Fake MCP server v1 listening on stdio\n');
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const text = (id, value) => send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } });
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim() || mode === 'silent') continue;
    const m = JSON.parse(line);
    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-stdio', version: '1.0.0' } } });
    else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: ['argv', 'env', 'pid', 'crash'].map((name) => ({ name, inputSchema: { type: 'object' } })) } });
    else if (m.method === 'tools/call') {
      const name = m.params && m.params.name;
      if (name === 'argv') text(m.id, args);
      else if (name === 'env') text(m.id, { names: Object.keys(process.env).sort(), value: process.env[(m.params.arguments || {}).name] });
      else if (name === 'pid') text(m.id, process.pid);
      else if (name === 'crash') process.exit(3);
      else send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown tool' } });
    } else if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } });
  }
});
process.stdin.on('end', () => process.exit(0));
`;

/**
 * Write the fake server into a directory.
 *
 * @param dir - An existing (temporary) directory
 * @returns The script's absolute path; run it with `process.execPath`
 */
export async function writeFakeStdioMcpServer(dir: string): Promise<string> {
  const file = path.join(dir, 'fake-mcp-server.cjs');
  await fs.writeFile(file, SCRIPT, 'utf8');
  return file;
}

/**
 * Is a process still there?
 *
 * @param pid - Process id
 * @returns True while it runs
 */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
