/**
 * What the relay brings about shared connections:
 *
 * - `connections_changed` — the list in Cloud changed: read it again;
 * - `connection_call` — an agent on another of the owner's computers uses a
 *   tool installed on this one. Cloud checked who may and signed the call
 *   (relay-signature drops an unsigned one); it is run by the same pool that
 *   serves this computer's own agents, each remote agent with its own
 *   running copy, and answered straight to the calling computer;
 * - `connection_result` — the answer to a call made from here.
 *
 * Arguments and answers are never logged.
 *
 * @module services/connector/shared-connections-inbound.service
 */

import { gzipSync } from 'zlib';
import { SHARED_CONNECTIONS_CONSTANTS } from '../../constants.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { filterToolsBody, deniedToolsFor, isDeniedCall } from '../../controllers/connector/remote-mcp-tool-policy.js';
import { isCommandServer, type RemoteMcpServer } from './remote-mcp.service.js';
import type { StdioMcpPool, StdioRpcMessage } from './remote-mcp-stdio.service.js';
import { parseConnectionCall, type ConnectionResultData, type SharedConnection } from './shared-connections.contract.js';

const C = SHARED_CONNECTIONS_CONSTANTS;

/** The relay (CloudSyncService). */
export interface SharedConnectionsRelay {
  on(event: 'message', listener: (msg: { type: string; payload: unknown; fromDeviceName?: string }) => void): unknown;
  off(event: 'message', listener: (msg: { type: string; payload: unknown; fromDeviceName?: string }) => void): unknown;
  sendToPeerQueueId(peerQueueId: string, type: 'connection_result', payload: unknown): Promise<unknown>;
}

/** Collaborators. */
export interface SharedConnectionsInboundDeps {
  relay: SharedConnectionsRelay;
  shared: { sync(): Promise<void>; onResult(raw: unknown): boolean; get(id: string): Promise<SharedConnection | undefined>; thisInstance(): Promise<string> };
  servers: { get(id: string): Promise<RemoteMcpServer | undefined> };
  stdio: Pick<StdioMcpPool, 'forward'>;
  logger?: ComponentLogger;
}

/**
 * An answer as it travels: large ones are packed, and one that is still too
 * large says so instead of being cut.
 *
 * @param callId - The call
 * @param out - What the tool answered
 * @returns The message's data
 */
export function packResult(callId: string, out: { status: number; body?: unknown }): ConnectionResultData {
  if (out.body === undefined) return { v: 1, callId, status: out.status };
  const json = JSON.stringify(out.body);
  if (json.length <= C.PACK_OVER_BYTES) return { v: 1, callId, status: out.status, body: out.body };
  const gz = gzipSync(json).toString('base64');
  if (gz.length > C.MAX_RELAY_BYTES) return { v: 1, callId, status: 413, error: 'The answer is too large to pass between computers. Ask for less at a time.' };
  return { v: 1, callId, status: out.status, gz };
}

/**
 * Handles the relay messages — see module docs.
 */
export class SharedConnectionsInbound {
  private readonly logger: ComponentLogger;
  private readonly listener = (msg: { type: string; payload: unknown; fromDeviceName?: string }): void => void this.handle(msg);

  constructor(private readonly deps: SharedConnectionsInboundDeps) {
    this.logger = deps.logger ?? LoggerService.getInstance().createComponentLogger('SharedConnectionsInbound');
  }

  /** Start listening. */
  start(): void {
    this.deps.relay.on('message', this.listener);
  }

  /** Stop listening. */
  stop(): void {
    this.deps.relay.off('message', this.listener);
  }

  /**
   * One relay message. Never throws.
   *
   * @param msg - The message; for a call `fromDeviceName` is the queue to answer (from the signed part)
   */
  async handle(msg: { type: string; payload: unknown; fromDeviceName?: string }): Promise<void> {
    if (msg.type === 'connections_changed') {
      await this.deps.shared.sync();
      return;
    }
    if (msg.type === 'connection_result') {
      if (!this.deps.shared.onResult(msg.payload)) this.logger.debug('An answer nobody waits for any more');
      return;
    }
    if (msg.type !== 'connection_call') return;
    const call = parseConnectionCall(msg.payload);
    const replyTo = msg.fromDeviceName;
    if (!call || !replyTo) {
      this.logger.warn('Dropped a connection call that is not one');
      return;
    }
    let result: ConnectionResultData;
    try {
      result = await this.run(call);
    } catch (err) {
      this.logger.warn('A tool used from another computer failed', { id: call.connectionId, error: err instanceof Error ? err.name : 'unknown' });
      result = { v: 1, callId: call.callId, status: 502, error: 'The tool could not be used on the computer it is installed on.' };
    }
    try {
      await this.deps.relay.sendToPeerQueueId(replyTo, 'connection_result', result);
    } catch (err) {
      this.logger.warn('Could not answer another computer', { id: call.connectionId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async run(call: NonNullable<ReturnType<typeof parseConnectionCall>>): Promise<ConnectionResultData> {
    const refuse = (error: string): ConnectionResultData => ({ v: 1, callId: call.callId, status: 403, error });
    const [shared, server, here] = await Promise.all([this.deps.shared.get(call.connectionId), this.deps.servers.get(call.connectionId), this.deps.shared.thisInstance()]);
    // Cloud checked already; this computer does not run its programs for others on anyone's word alone.
    if (!shared || shared.kind !== 'local' || shared.hostInstanceId !== here || shared.relay === false) return refuse('This tool is not offered to other computers.');
    if (shared.machines.mode === 'some' && !shared.machines.instanceIds.includes(call.fromInstanceId)) return refuse('This computer may not use that tool.');
    if (!server || !isCommandServer(server)) return refuse('This tool is no longer installed there.');
    const denied = deniedToolsFor(server);
    const messages = call.messages as StdioRpcMessage[];
    if (messages.some((m) => isDeniedCall(m, denied))) return refuse('Agents may not use that action.');
    const out = await this.deps.stdio.forward(
      { id: server.id, label: server.label, command: server.command, args: server.args ?? [], env: server.env ?? {} },
      `${call.fromInstanceId}/${call.session}`,
      messages,
      call.batch,
    );
    this.logger.info('A tool here was used from another computer', { id: server.id, from: call.fromDeviceName ?? call.fromInstanceId, status: out.status });
    const body = out.body !== undefined && denied.size > 0 ? (JSON.parse(filterToolsBody(JSON.stringify(out.body), 'application/json', denied)) as unknown) : out.body;
    return packResult(call.callId, { status: out.status, ...(body !== undefined ? { body } : {}) });
  }
}
