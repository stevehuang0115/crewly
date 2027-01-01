/**
 * Which machine gets an ordinary message the owner wrote to the Crewly bot.
 *
 * The owner's DM with the Crewly bot is shared by every machine of the
 * account, and Cloud delivers a message there to the primary machine only:
 * 「帮我在 mini 的 crewly 上添加…」 was answered by another machine's
 * orchestrator (2026-12-16). Now the machine that hears a new message asks
 * "which machine?" with the same buttons / dropdown the `login` and
 * `install` commands use, and the chosen machine's orchestrator gets it. The
 * thread then stays with that machine. A message that names a machine
 * (`… on mac-mini.lan`, 「在 mac-mini.lan 上…」) skips the question, and so
 * does a reply in a thread a machine's own notice started.
 *
 * Another machine never gets the owner's words passed to it: it gets a
 * pointer and reads the message from Slack itself (see slack-owner-pointer).
 *
 * @module services/harness/owner-message-router
 */

import { brand } from '../../../../config/brand.js';
import * as fs from 'fs';
import * as path from 'path';
import { OWNER_MESSAGE_ROUTING_CONSTANTS as C } from '../../constants.js';
import type { SlackBlock, SlackIncomingMessage } from '../../types/slack.types.js';
import {
	buildMachinePickerBlocks,
	extractExplicitMachineTarget,
	extractMachineFromThreadText,
	matchMachineChoice,
	type MachineChoice,
	type ParsedMachinePickerInteraction,
} from './machine-routing.utils.js';
import { looksLikeAuthCode, unwrapReply, type ReloginReplyTarget } from './harness-relogin.service.js';

/** What the router needs from the sibling relay. */
export interface OwnerMessageSiblings {
	hasSiblings(): boolean;
	listMachines?(): Promise<MachineChoice[]>;
	/** Hand the pointed message to one machine; true when it confirmed taking it */
	messageOn?(targetInstanceId: string, target: ReloginReplyTarget): Promise<boolean>;
	passCode(text: string, target: ReloginReplyTarget, targetInstanceId?: string): Promise<number>;
}

/** What the router posts through (the owner-DM service). */
export interface OwnerMessageNotifier {
	sendToOwner(text: string, target?: ReloginReplyTarget | null): Promise<unknown>;
	sendBlocksToOwner?(text: string, blocks: SlackBlock[], target?: ReloginReplyTarget | null): Promise<{ channelId: string; messageTs: string } | null>;
	updateOwnerMessage?(channelId: string, messageTs: string, text: string): Promise<void>;
	readThreadRootText?(channelId: string, threadTs: string): Promise<string | null>;
}

/** Dependencies of {@link OwnerMessageRouter}. */
export interface OwnerMessageRouterDeps {
	siblings: () => OwnerMessageSiblings | null;
	notifier: OwnerMessageNotifier;
	/** Give the message to this machine's orchestrator, as if Slack had just delivered it */
	deliverLocal: (message: SlackIncomingMessage) => void;
	/** Where thread → machine routes are kept across restarts (omit for memory only) */
	storeFile?: string;
	now?: () => number;
	logger?: { info: (message: string, meta?: Record<string, unknown>) => void; warn: (message: string, meta?: Record<string, unknown>) => void };
}

interface PendingPick {
	id: string;
	message: SlackIncomingMessage;
	target: ReloginReplyTarget;
	machines: MachineChoice[];
	picker: { channelId: string; messageTs: string } | null;
	timer: ReturnType<typeof setTimeout>;
	reminded: boolean;
}

interface ThreadRoute {
	instanceId: string;
	name: string;
	local: boolean;
	until: number;
}

const keyOf = (target: ReloginReplyTarget): string => `${target.channelId}:${target.threadTs ?? ''}`;

/** Asks which machine an owner DM is for and hands it there. */
export class OwnerMessageRouter {
	private readonly pending = new Map<string, PendingPick>();
	private readonly routes = new Map<string, ThreadRoute>();
	private readonly now: () => number;
	private seq = 0;

	/**
	 * @param deps - Dependencies
	 */
	constructor(private readonly deps: OwnerMessageRouterDeps) {
		this.now = deps.now ?? Date.now;
		this.loadRoutes();
	}

	/**
	 * Offer an owner DM (already declined by every other interceptor).
	 *
	 * @param message - Inbound Slack message, known to be the owner writing in the orc scope
	 * @param target - Where it was written
	 * @returns True when taken: the caller must not pass it to the orchestrator itself
	 */
	intercept(message: SlackIncomingMessage, target: ReloginReplyTarget): boolean {
		if (message.routedDelivery || message.hasFiles || !message.text?.trim()) return false;
		// Only the shared DM has this problem: Cloud hands it to one machine.
		if (message.source !== 'cloud' || target.agentSession || !target.messageTs) return false;
		const siblings = this.deps.siblings();
		if (!siblings?.hasSiblings() || typeof siblings.messageOn !== 'function') return false;
		if (typeof this.deps.notifier.sendBlocksToOwner !== 'function') return false;

		const inThread = Boolean(target.threadTs) && target.threadTs !== target.messageTs;
		const open = inThread ? this.pendingInThread(target) : null;
		if (open) {
			this.answerPickerByText(open, message.text);
			return true;
		}
		void this.route(message, target, inThread, siblings).catch((error: unknown) => {
			this.deps.logger?.warn('Could not route the owner\'s message; this machine takes it', { error: error instanceof Error ? error.message : String(error) });
			this.deliverHere(message);
		});
		return true;
	}

	/**
	 * A click on the picker's button, dropdown or Cancel.
	 *
	 * @param interaction - Parsed picker interaction
	 * @returns True when it belonged to a picker of this router
	 */
	async handleMachinePickerChoice(interaction: ParsedMachinePickerInteraction): Promise<boolean> {
		const pick = this.pending.get(interaction.requestId);
		if (!pick) return false;
		if (interaction.cancelled) {
			this.close(pick);
			await this.say(pick, 'Cancelled. No machine got this message.');
			return true;
		}
		const chosen = pick.machines.find((m) => m.instanceId === interaction.instanceId);
		if (!chosen) return false;
		this.close(pick);
		await this.send(pick, chosen);
		return true;
	}

	/** Stop the timers (tests, shutdown). Open questions are dropped. */
	dispose(): void {
		for (const pick of this.pending.values()) clearTimeout(pick.timer);
		this.pending.clear();
	}

	private async route(message: SlackIncomingMessage, target: ReloginReplyTarget, inThread: boolean, siblings: OwnerMessageSiblings): Promise<void> {
		const machines = (await siblings.listMachines?.().catch(() => [])) ?? [];
		if (machines.length < 2) return this.deliverHere(message);

		if (inThread) {
			const known = this.routeOf(target);
			const machine = known ? machines.find((m) => m.instanceId === known.instanceId) ?? null : await this.machineOfThreadRoot(target, machines);
			if (!machine) {
				// A thread nobody routed (it began before this, or on this machine): as before.
				if (!known) this.remember(target, machines.find((m) => m.isLocal) ?? null);
				return this.deliverHere(message);
			}
			if (!known) this.remember(target, machine);
			if (machine.isLocal) return this.deliverHere(message);
			// A login code for a sign-in that machine started: typed in there, shown to no orchestrator.
			if (looksLikeAuthCode(unwrapReply(message.text))) {
				const sent = await siblings.passCode(message.text, target, machine.instanceId);
				if (sent === 0) await this.deps.notifier.sendToOwner(`I could not pass that to \`${machine.name}\`: it is not reachable right now. Nothing changed there.`, target);
				return;
			}
			return this.forward(message, target, machine, siblings, null);
		}

		const named = extractExplicitMachineTarget(message.text).machine;
		const match = named ? matchMachineChoice(named, machines) : null;
		if (match) {
			this.remember(target, match);
			if (match.isLocal) return this.deliverHere(message);
			return this.forward(message, target, match, siblings, null);
		}
		await this.ask(message, target, machines);
	}

	private async ask(message: SlackIncomingMessage, target: ReloginReplyTarget, machines: MachineChoice[]): Promise<void> {
		const id = `om-${++this.seq}-${this.now().toString(36)}`;
		const blocks = buildMachinePickerBlocks({ requestId: id, commandLabel: 'this message', machines, prompt: 'Which machine should get this message?' });
		const fallback = `Which machine should get this message? Reply with one of: ${machines.map((m) => m.name).join(', ')}`;
		const picker = (await this.deps.notifier.sendBlocksToOwner?.(fallback, blocks, target)) ?? null;
		if (!picker) return this.deliverHere(message);
		const pick: PendingPick = {
			id,
			message,
			target,
			machines,
			picker,
			reminded: false,
			timer: setTimeout(() => void this.expire(id), C.PICK_WAIT_MS),
		};
		pick.timer.unref?.();
		this.pending.set(id, pick);
	}

	/** Nobody chose: this machine takes it, as it did before the question existed. */
	private async expire(id: string): Promise<void> {
		const pick = this.pending.get(id);
		if (!pick) return;
		this.close(pick);
		const local = pick.machines.find((m) => m.isLocal) ?? null;
		this.remember(pick.target, local);
		await this.say(pick, `No machine was chosen, so ${local ? `\`${local.name}\`` : 'this machine'} took it.`);
		this.deliverHere(pick.message);
	}

	private answerPickerByText(pick: PendingPick, text: string): void {
		const word = text.trim().toLowerCase();
		if (word === 'cancel' || word === '取消') {
			this.close(pick);
			void this.say(pick, 'Cancelled. No machine got this message.');
			return;
		}
		const chosen = matchMachineChoice(text, pick.machines);
		if (chosen) {
			this.close(pick);
			void this.send(pick, chosen);
			return;
		}
		if (pick.reminded) return;
		pick.reminded = true;
		void this.deps.notifier.sendToOwner('Choose a machine above first (or reply with its name), then write the rest.', pick.target);
	}

	private async send(pick: PendingPick, chosen: MachineChoice): Promise<void> {
		this.remember(pick.target, chosen);
		if (chosen.isLocal) {
			await this.say(pick, `Sent to \`${chosen.name}\`.`);
			return this.deliverHere(pick.message);
		}
		const siblings = this.deps.siblings();
		if (!siblings) return this.deliverHere(pick.message);
		await this.say(pick, `Sending to \`${chosen.name}\`…`);
		await this.forward(pick.message, pick.target, chosen, siblings, pick);
	}

	private async forward(
		message: SlackIncomingMessage,
		target: ReloginReplyTarget,
		machine: MachineChoice,
		siblings: OwnerMessageSiblings,
		pick: PendingPick | null,
	): Promise<void> {
		const took = (await siblings.messageOn?.(machine.instanceId, target).catch(() => false)) ?? false;
		if (took) {
			if (pick) await this.say(pick, `Sent to \`${machine.name}\`.`);
			return;
		}
		// Not reachable, or on a version that cannot take a message yet.
		const local = (await siblings.listMachines?.().catch(() => []))?.find((m) => m.isLocal) ?? null;
		this.remember(target, local);
		const note = brand`\`${machine.name}\` did not take it (it may be offline, or need a Crewly update), so ${local ? `\`${local.name}\`` : 'this machine'} took it instead.`;
		if (pick) await this.say(pick, note);
		else await this.deps.notifier.sendToOwner(note, target);
		this.deliverHere(message);
	}

	private async machineOfThreadRoot(target: ReloginReplyTarget, machines: MachineChoice[]): Promise<MachineChoice | null> {
		if (!target.threadTs) return null;
		const root = await this.deps.notifier.readThreadRootText?.(target.channelId, target.threadTs).catch(() => null);
		const hint = extractMachineFromThreadText(root);
		return hint ? matchMachineChoice(hint, machines) : null;
	}

	private deliverHere(message: SlackIncomingMessage): void {
		this.deps.deliverLocal({ ...message, routedDelivery: true });
	}

	private async say(pick: PendingPick, text: string): Promise<void> {
		if (pick.picker) await this.deps.notifier.updateOwnerMessage?.(pick.picker.channelId, pick.picker.messageTs, text);
	}

	private close(pick: PendingPick): void {
		clearTimeout(pick.timer);
		this.pending.delete(pick.id);
	}

	private pendingInThread(target: ReloginReplyTarget): PendingPick | null {
		const key = keyOf(target);
		for (const pick of this.pending.values()) if (keyOf(pick.target) === key) return pick;
		return null;
	}

	private routeOf(target: ReloginReplyTarget): ThreadRoute | null {
		const key = keyOf(target);
		const route = this.routes.get(key);
		if (!route) return null;
		if (route.until > this.now()) return route;
		this.routes.delete(key);
		return null;
	}

	private remember(target: ReloginReplyTarget, machine: MachineChoice | null): void {
		if (!machine || !target.threadTs) return;
		this.routes.delete(keyOf(target));
		this.routes.set(keyOf(target), { instanceId: machine.instanceId, name: machine.name, local: machine.isLocal, until: this.now() + C.THREAD_ROUTE_TTL_MS });
		while (this.routes.size > C.THREAD_ROUTES_MAX) this.routes.delete(this.routes.keys().next().value as string);
		this.saveRoutes();
	}

	private loadRoutes(): void {
		if (!this.deps.storeFile) return;
		try {
			const raw = JSON.parse(fs.readFileSync(this.deps.storeFile, 'utf8')) as Record<string, ThreadRoute>;
			for (const [key, route] of Object.entries(raw)) {
				if (route && typeof route.instanceId === 'string' && typeof route.name === 'string' && typeof route.until === 'number' && route.until > this.now()) {
					this.routes.set(key, { instanceId: route.instanceId, name: route.name, local: route.local === true, until: route.until });
				}
			}
		} catch {
			// no file yet, or unreadable: start empty
		}
	}

	private saveRoutes(): void {
		if (!this.deps.storeFile) return;
		try {
			fs.mkdirSync(path.dirname(this.deps.storeFile), { recursive: true });
			const tmp = `${this.deps.storeFile}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.routes)));
			fs.renameSync(tmp, this.deps.storeFile);
		} catch (error) {
			this.deps.logger?.warn('Could not save the thread routes (kept in memory)', { error: error instanceof Error ? error.message : String(error) });
		}
	}
}
