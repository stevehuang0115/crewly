/**
 * Carries the owner's `login` reply to the machine that is signed out, over
 * the Cloud relay queue.
 *
 * The owner's DM with the Crewly bot is shared by every machine of the
 * account, and Cloud delivers a message there (thread replies included) to
 * the primary machine only. A machine that asked "reply `login`" but is not
 * the primary never heard the reply, and the primary, with nothing signed
 * out, asked "which one should I sign in?" (2026-11-20). Now the machine
 * that hears it asks the others first; the one that is signed out starts
 * its sign-in, answers in the same thread, and confirms. A login code the
 * owner then writes in that thread is passed on the same way.
 *
 * Same shape as runtime-consent.relay.ts.
 *
 * @module services/harness/relogin-reply.relay
 */

import * as os from 'os';
import { randomUUID } from 'crypto';
import { RELOGIN_RELAY_CONSTANTS } from '../../constants.js';
import { LoggerService } from '../core/logger.service.js';
import { isHarnessId, type HarnessId } from './harness.types.js';
import type { MachineChoice } from './machine-routing.utils.js';
import { createOwnerPointerReader, parseOwnerPointer, pointerOf, type OwnerMessagePointer, type OwnerMessagePointerReader } from '../slack/slack-owner-pointer.js';
import type { HarnessReloginService, ReloginReplyTarget } from './harness-relogin.service.js';

/** What travels on the relay. */
export type ReloginWireMessage =
	| { v: number; kind: 'ask'; id: string; pointer: OwnerMessagePointer; fromInstanceId: string; targetInstanceId?: string; harnessId?: HarnessId }
	| { v: number; kind: 'install'; id: string; harnessId: HarnessId; pointer: OwnerMessagePointer; fromInstanceId: string; targetInstanceId?: string }
	| { v: number; kind: 'ack'; id: string; fromInstanceId: string }
	| { v: number; kind: 'code'; id: string; pointer: OwnerMessagePointer; fromInstanceId: string; targetInstanceId?: string }
	/** An ordinary owner message for ONE machine's orchestrator (always directed) */
	| { v: number; kind: 'message'; id: string; pointer: OwnerMessagePointer; fromInstanceId: string; targetInstanceId: string };

/** What the relogin service forwards through. */
export interface ReloginSiblingRelay {
	/** Whether the account is known to have another machine (cheap, synchronous) */
	hasSiblings(): boolean;
	/** List this machine and all other known online machines of this account. */
	listMachines?(): Promise<MachineChoice[]>;
	/**
	 * Ask the other machines to sign in.
	 *
	 * @param harnessId - Harness the owner named, or null for "whatever is signed out"
	 * @param target - Conversation the owner wrote in
	 * @returns True when another machine took it before the wait ran out
	 */
	ask(harnessId: HarnessId | null, target: ReloginReplyTarget | null): Promise<boolean>;
	/**
	 * Send a directed sign-in request to ONE specific sibling machine.
	 *
	 * @param targetInstanceId - Target machine's device/instance id
	 * @param harnessId - Harness to sign in, or null for bare `login`
	 * @param target - Conversation the owner wrote in
	 * @returns True when that machine confirmed taking it
	 */
	askOn?(targetInstanceId: string, harnessId: HarnessId | null, target: ReloginReplyTarget | null): Promise<boolean>;
	/**
	 * Send a directed harness install request to ONE specific sibling machine.
	 *
	 * @param targetInstanceId - Target machine's device/instance id
	 * @param harnessId - Harness to install
	 * @param target - Conversation the owner wrote in
	 * @returns True when that machine confirmed taking it
	 */
	installOn?(targetInstanceId: string, harnessId: HarnessId, target: ReloginReplyTarget | null): Promise<boolean>;
	/**
	 * Pass a login code to the other machines; the one signing in from that
	 * thread types it in.
	 *
	 * @param text - What the owner wrote (never logged)
	 * @param target - The thread it was written in
	 * @param targetInstanceId - Optional specific machine to route the code to
	 * @returns How many machines it was sent to
	 */
	passCode(text: string, target: ReloginReplyTarget, targetInstanceId?: string): Promise<number>;
	/**
	 * Hand an ordinary owner message to ONE machine: its orchestrator gets it
	 * and answers in the same thread.
	 *
	 * @param targetInstanceId - Target machine's device/instance id
	 * @param target - The message (conversation, thread and timestamp)
	 * @returns True when that machine confirmed taking it
	 */
	messageOn?(targetInstanceId: string, target: ReloginReplyTarget): Promise<boolean>;
}

/** What the relay needs from the rest of the backend (injectable). */
export interface ReloginRelayDeps {
	/** This machine's instance id */
	selfId: () => Promise<string>;
	/** Human-readable hostname of this machine (default `os.hostname()`) */
	selfName?: () => string;
	/** The account's machines: instance id → relay queue id */
	accountInstances: () => Promise<Map<string, string>>;
	/** Known devices with names and online status (for machine picker & hostname matching) */
	listDevices?: () => Array<{ deviceId: string; deviceName?: string; status?: string; isLocal?: boolean }>;
	/** Whether the account is known to have another machine */
	hasOtherMachines: () => boolean;
	/** Put a message on another machine's relay queue */
	send: (queueId: string, message: ReloginWireMessage) => Promise<void>;
	/**
	 * Give an owner message another machine passed here to this machine's
	 * orchestrator. Returns false when it cannot be delivered.
	 */
	deliverOwnerMessage?: (message: { channelId: string; ts: string; threadTs?: string; text: string; userId: string }) => boolean;
	/** How long to wait for a confirmation (ms); defaults to the constant */
	ackWaitMs?: number;
	logger?: { info: (message: string, meta?: Record<string, unknown>) => void; warn: (message: string, meta?: Record<string, unknown>) => void };
}

/**
 * Read a relay payload as a relogin message.
 *
 * @param payload - The relay payload (`data`)
 * @returns The message, or null when it is not a valid one
 *
 * @example
 * ```ts
 * parseReloginWire({ v: 1, kind: 'ack', id: 'a1', fromInstanceId: 'mini' }); // the ack
 * parseReloginWire({ v: 1, kind: 'ask', id: 'a1', harnessId: 'nope', fromInstanceId: 'mbp' }); // null
 * ```
 */
export function parseReloginWire(payload: unknown): ReloginWireMessage | null {
	if (!payload || typeof payload !== 'object') return null;
	const p = payload as Record<string, unknown>;
	const v = RELOGIN_RELAY_CONSTANTS.RELAY_WIRE_VERSION;
	if (p['v'] !== v) return null;
	const id = p['id'];
	const fromInstanceId = p['fromInstanceId'];
	if (typeof id !== 'string' || !id || typeof fromInstanceId !== 'string' || !fromInstanceId) return null;
	if (p['kind'] === 'ack') return { v, kind: 'ack', id, fromInstanceId };
	const targetInstanceId = typeof p['targetInstanceId'] === 'string' && p['targetInstanceId'] ? p['targetInstanceId'] : undefined;
	if (p['kind'] === 'install') {
		const pointer = parseOwnerPointer(p['pointer']);
		if (!pointer || !isHarnessId(p['harnessId'])) return null;
		return { v, kind: 'install', id, harnessId: p['harnessId'], pointer, fromInstanceId, ...(targetInstanceId ? { targetInstanceId } : {}) };
	}
	if (p['kind'] === 'message') {
		const pointer = parseOwnerPointer(p['pointer']);
		// Never to an agent's own bot DM, and never undirected.
		if (!pointer || pointer.botDm || !targetInstanceId) return null;
		return { v, kind: 'message', id, pointer, fromInstanceId, targetInstanceId };
	}
	if (p['kind'] !== 'ask' && p['kind'] !== 'code') return null;
	const pointer = parseOwnerPointer(p['pointer']);
	if (!pointer) return null;
	if (p['kind'] === 'ask') {
		const harnessId = isHarnessId(p['harnessId']) ? p['harnessId'] : undefined;
		return { v, kind: 'ask', id, pointer, fromInstanceId, ...(targetInstanceId ? { targetInstanceId } : {}), ...(harnessId ? { harnessId } : {}) };
	}
	return { v, kind: 'code', id, pointer, fromInstanceId, ...(targetInstanceId ? { targetInstanceId } : {}) };
}

/** A relay plus the hook its listener feeds confirmations into. */
export interface ReloginRelayHandle {
	relay: ReloginSiblingRelay;
	/** Record that another machine took a request. */
	acked: (id: string) => void;
}

/**
 * Build the sibling relay the relogin service asks through.
 *
 * @param deps - Dependencies
 * @returns The relay and its confirmation hook
 */
export function createReloginSiblingRelay(deps: ReloginRelayDeps): ReloginRelayHandle {
	const waiting = new Map<string, (took: boolean) => void>();
	/**
	 * Put a message on every other machine's queue.
	 *
	 * @param build - Makes the message from this machine's id
	 * @returns How many machines it was sent to
	 */
	const broadcast = async (build: (selfId: string) => ReloginWireMessage): Promise<number> => {
		const selfId = await deps.selfId();
		const instances = await deps.accountInstances();
		const message = build(selfId);
		const results = await Promise.all(
			[...instances].filter(([instanceId]) => instanceId !== selfId).map(async ([instanceId, queueId]) => {
				try {
					await deps.send(queueId, message);
					return true;
				} catch (error) {
					deps.logger?.warn('Could not pass the sign-in message to a machine', { instanceId, error: error instanceof Error ? error.message : String(error) });
					return false;
				}
			}),
		);
		return results.filter(Boolean).length;
	};
	const sendDirect = async (targetInstanceId: string, build: (selfId: string) => ReloginWireMessage): Promise<boolean> => {
		const selfId = await deps.selfId();
		if (targetInstanceId === selfId) return false;
		const instances = await deps.accountInstances();
		const queueId = instances.get(targetInstanceId);
		if (!queueId) {
			deps.logger?.warn('Target machine has no active relay queue', { targetInstanceId });
			return false;
		}
		try {
			await deps.send(queueId, build(selfId));
			return true;
		} catch (error) {
			deps.logger?.warn('Could not pass the message to target machine', {
				targetInstanceId,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	};

	const awaitAck = async (id: string, dispatch: () => Promise<boolean>): Promise<boolean> => {
		const answered = new Promise<boolean>((resolve) => waiting.set(id, resolve));
		const sent = await dispatch();
		if (!sent) {
			waiting.delete(id);
			return false;
		}
		const timer = setTimeout(() => waiting.get(id)?.(false), deps.ackWaitMs ?? RELOGIN_RELAY_CONSTANTS.ACK_WAIT_MS);
		timer.unref?.();
		try {
			return await answered;
		} finally {
			clearTimeout(timer);
			waiting.delete(id);
		}
	};

	const relay: ReloginSiblingRelay = {
		hasSiblings: () => deps.hasOtherMachines(),
		listMachines: async () => {
			const selfId = await deps.selfId();
			const selfName = deps.selfName ? deps.selfName() : os.hostname();
			const instances = await deps.accountInstances();
			const devices = deps.listDevices ? deps.listDevices() : [];
			const byId = new Map<string, MachineChoice>();
			byId.set(selfId, { instanceId: selfId, name: selfName, isLocal: true, online: true });
			for (const d of devices) {
				if (!d.deviceId || !d.deviceName) continue;
				const isLocal = d.isLocal === true || d.deviceId === selfId;
				const online = isLocal || d.status === 'online' || instances.has(d.deviceId);
				if (!online) continue;
				byId.set(d.deviceId, {
					instanceId: d.deviceId,
					name: d.deviceName,
					isLocal,
					online: true,
				});
			}
			for (const instanceId of instances.keys()) {
				if (!byId.has(instanceId)) {
					byId.set(instanceId, { instanceId, name: instanceId, isLocal: instanceId === selfId, online: true });
				}
			}
			return [...byId.values()].sort((a, b) => (a.isLocal === b.isLocal ? a.name.localeCompare(b.name) : a.isLocal ? -1 : 1));
		},
		passCode: async (_text, target, targetInstanceId) => {
			// The text stays here: the other machine reads it from Slack.
			const pointer = pointerOf(target);
			if (!pointer) return 0;
			if (targetInstanceId) {
				const ok = await sendDirect(targetInstanceId, (selfId) => ({
					v: RELOGIN_RELAY_CONSTANTS.RELAY_WIRE_VERSION,
					kind: 'code',
					id: randomUUID(),
					pointer,
					fromInstanceId: selfId,
					targetInstanceId,
				}));
				return ok ? 1 : 0;
			}
			return broadcast((selfId) => ({ v: RELOGIN_RELAY_CONSTANTS.RELAY_WIRE_VERSION, kind: 'code', id: randomUUID(), pointer, fromInstanceId: selfId }));
		},
		ask: async (harnessId, target) => {
			const pointer = pointerOf(target);
			if (!pointer) return false;
			const id = randomUUID();
			return awaitAck(id, async () => {
				const sent = await broadcast((selfId) => ({
					v: RELOGIN_RELAY_CONSTANTS.RELAY_WIRE_VERSION,
					kind: 'ask',
					id,
					pointer,
					fromInstanceId: selfId,
					...(harnessId ? { harnessId } : {}),
				}));
				return sent > 0;
			});
		},
		askOn: async (targetInstanceId, harnessId, target) => {
			const pointer = pointerOf(target);
			if (!pointer) return false;
			const id = randomUUID();
			return awaitAck(id, () =>
				sendDirect(targetInstanceId, (selfId) => ({
					v: RELOGIN_RELAY_CONSTANTS.RELAY_WIRE_VERSION,
					kind: 'ask',
					id,
					pointer,
					fromInstanceId: selfId,
					targetInstanceId,
					...(harnessId ? { harnessId } : {}),
				})),
			);
		},
		messageOn: async (targetInstanceId, target) => {
			const pointer = pointerOf(target);
			if (!pointer || pointer.botDm) return false;
			const id = randomUUID();
			return awaitAck(id, () =>
				sendDirect(targetInstanceId, (selfId) => ({
					v: RELOGIN_RELAY_CONSTANTS.RELAY_WIRE_VERSION,
					kind: 'message',
					id,
					pointer,
					fromInstanceId: selfId,
					targetInstanceId,
				})),
			);
		},
		installOn: async (targetInstanceId, harnessId, target) => {
			const pointer = pointerOf(target);
			if (!pointer) return false;
			const id = randomUUID();
			return awaitAck(id, () =>
				sendDirect(targetInstanceId, (selfId) => ({
					v: RELOGIN_RELAY_CONSTANTS.RELAY_WIRE_VERSION,
					kind: 'install',
					id,
					harnessId,
					pointer,
					fromInstanceId: selfId,
					targetInstanceId,
				})),
			);
		},
	};
	return { relay, acked: (id) => waiting.get(id)?.(true) };
}

/**
 * Handle a relogin message that arrived over the relay.
 *
 * Only a machine of this account is listened to: the sender must be in the
 * account's machine list, and the confirmation goes to the queue that list
 * names, never to one the message names.
 *
 * @param payload - The relay payload (`data`)
 * @param relogin - This machine's relogin service
 * @param handle - This machine's relay (for confirmations it is waiting on)
 * @param deps - Dependencies
 * @returns What was done with it
 */
export async function receiveReloginWire(
	payload: unknown,
	relogin: Pick<HarnessReloginService, 'handleSiblingLogin' | 'handleSiblingCode' | 'hasOpenSignIn' | 'noteUncheckedReply'> & {
		handleSiblingInstall?: (harnessId: HarnessId, target: ReloginReplyTarget) => boolean;
		handleDirectedSiblingLogin?: (text: string, target: ReloginReplyTarget, harnessId?: HarnessId) => boolean;
	},
	handle: Pick<ReloginRelayHandle, 'acked'>,
	deps: ReloginRelayDeps,
	reader: Pick<OwnerMessagePointerReader, 'read' | 'shouldNote'>,
): Promise<'ignored' | 'nothing_signed_out' | 'taken' | 'ack' | 'code_typed' | 'code_not_mine' | 'refused' | 'unreadable' | 'message_delivered' | 'message_undeliverable'> {
	const message = parseReloginWire(payload);
	if (!message) return 'ignored';
	const selfId = await deps.selfId();
	if (message.fromInstanceId === selfId) return 'ignored';
	const senderQueue = (await deps.accountInstances()).get(message.fromInstanceId);
	if (!senderQueue) {
		deps.logger?.warn('Sign-in message from a machine that is not in this account; ignored', { fromInstanceId: message.fromInstanceId });
		return 'ignored';
	}
	if (message.kind === 'ack') {
		handle.acked(message.id);
		return 'ack';
	}
	if (message.targetInstanceId && message.targetInstanceId !== selfId) {
		return 'ignored';
	}
	const isDirected = message.targetInstanceId === selfId;
	if (message.kind === 'message') {
		if (!isDirected || !deps.deliverOwnerMessage) return 'ignored';
		const found = await reader.read(message.pointer);
		if (found.status !== 'ok') return found.status;
		const delivered = deps.deliverOwnerMessage({
			channelId: message.pointer.channel,
			ts: found.ts,
			...(found.inThread && message.pointer.threadTs ? { threadTs: message.pointer.threadTs } : {}),
			text: found.text,
			userId: found.userId,
		});
		if (!delivered) return 'message_undeliverable';
		try {
			await deps.send(senderQueue, { v: RELOGIN_RELAY_CONSTANTS.RELAY_WIRE_VERSION, kind: 'ack', id: message.id, fromInstanceId: selfId });
		} catch (error) {
			deps.logger?.warn('Could not confirm the owner message to the machine that passed it on', { error: error instanceof Error ? error.message : String(error) });
		}
		return 'message_delivered';
	}
	// Undirected broadcast requests only matter when this machine already has an open sign-in.
	// Directed requests (`targetInstanceId === selfId`) and installs explicitly target this machine.
	if (!isDirected && message.kind !== 'install' && !relogin.hasOpenSignIn()) {
		return message.kind === 'code' ? 'code_not_mine' : 'nothing_signed_out';
	}
	if (message.kind === 'code' && !relogin.hasOpenSignIn()) {
		return 'code_not_mine';
	}
	const found = await reader.read(message.pointer);
	if (found.status !== 'ok') {
		if (found.status === 'unreadable' && reader.shouldNote()) relogin.noteUncheckedReply();
		return found.status;
	}
	if (!found.target) return 'refused';
	if (message.kind === 'code') return relogin.handleSiblingCode(found.text, found.target) ? 'code_typed' : 'code_not_mine';
	if (message.kind === 'install') {
		if (!relogin.handleSiblingInstall?.(message.harnessId, found.target)) return 'nothing_signed_out';
	} else if (isDirected && relogin.handleDirectedSiblingLogin) {
		if (!relogin.handleDirectedSiblingLogin(found.text, found.target, message.harnessId)) return 'nothing_signed_out';
	} else {
		if (!relogin.handleSiblingLogin(found.text, found.target)) return 'nothing_signed_out';
	}
	try {
		await deps.send(senderQueue, { v: RELOGIN_RELAY_CONSTANTS.RELAY_WIRE_VERSION, kind: 'ack', id: message.id, fromInstanceId: selfId });
	} catch (error) {
		deps.logger?.warn('Could not confirm the sign-in request to the machine that passed it on', { error: error instanceof Error ? error.message : String(error) });
	}
	return 'taken';
}

/** Hands a message another machine passed here to this machine's Slack bridge. */
type OwnerMessageDelivery = (message: { channelId: string; ts: string; threadTs?: string; text: string; userId: string }) => void;
let ownerMessageDelivery: OwnerMessageDelivery | null = null;

/**
 * Say how an owner message passed from another machine reaches this
 * machine's orchestrator. Until it is set such messages are not confirmed,
 * and the machine that passed one on keeps it.
 *
 * @param delivery - Delivery into the Slack bridge, or null to stop taking them
 */
export function setOwnerMessageDelivery(delivery: OwnerMessageDelivery | null): void {
	ownerMessageDelivery = delivery;
}

/**
 * The relay other services pass owner messages through, once started.
 *
 * @returns The sibling relay, or null before {@link startReloginReplyRelay}
 */
export function getReloginSiblingRelay(): ReloginSiblingRelay | null {
	return current?.relay ?? null;
}

let listening = false;
let current: ReloginRelayHandle | null = null;

/**
 * Start passing `login` replies between this account's machines: give the
 * relogin service its sibling relay and listen for `owner_relogin_reply` on
 * the Cloud relay. Idempotent. Never throws.
 *
 * @param relogin - This machine's relogin service
 */
export async function startReloginReplyRelay(relogin: HarnessReloginService): Promise<void> {
	const logger = LoggerService.getInstance().createComponentLogger('ReloginReplyRelay');
	try {
		const [{ CloudSyncService }, { accountInstances }, { DeviceIdentityService }] = await Promise.all([
			import('../cloud/cloud-sync.service.js'),
			import('../colleague/colleague.wiring.js'),
			import('../cloud/device-identity.service.js'),
		]);
		const sync = CloudSyncService.getInstance();
		const deps: ReloginRelayDeps = {
			selfId: async () => (await DeviceIdentityService.getInstance().getOrCreateIdentity()).deviceId,
			selfName: () => os.hostname(),
			accountInstances,
			listDevices: () => sync.getDevices(),
			hasOtherMachines: () => sync.isStarted() && sync.getDevices().some((d) => d.isLocal !== true),
			send: (queueId, message) => sync.sendToPeerQueueId(queueId, RELOGIN_RELAY_CONSTANTS.RELAY_MESSAGE_TYPE, message),
			deliverOwnerMessage: (m) => {
				if (!ownerMessageDelivery) return false;
				ownerMessageDelivery(m);
				return true;
			},
			logger,
		};
		// One handle for the life of the process: the listener below feeds
		// confirmations into the same relay every later call hands out.
		current ??= createReloginSiblingRelay(deps);
		const handle = current;
		const reader = await createOwnerPointerReader();
		relogin.setSiblings(handle.relay);
		if (listening) return;
		listening = true;
		sync.on('message', (msg: { type: string; payload: unknown }) => {
			if (msg.type !== RELOGIN_RELAY_CONSTANTS.RELAY_MESSAGE_TYPE) return;
			void receiveReloginWire(msg.payload, relogin, handle, deps, reader)
				.then((outcome) => logger.info('Sign-in message from another machine', { outcome }))
				.catch((error: unknown) => logger.warn('Sign-in message failed', { error: error instanceof Error ? error.message : String(error) }));
		});
		logger.info('Relogin reply relay started');
	} catch (error) {
		logger.warn('Relogin reply relay not started (non-fatal)', { error: error instanceof Error ? error.message : String(error) });
	}
}
