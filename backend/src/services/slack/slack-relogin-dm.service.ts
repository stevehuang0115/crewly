/**
 * Slack side of the harness re-login (onboarding Phase 2).
 *
 * - {@link SlackReloginDmService.sendToOwner}: DM the owner (the person who
 *   installed the Slack app) from **this machine's own orchestrator bot**
 *   ("Crewly Orc (<machine>)") when it is installed, else through the master
 *   bot, else the owner-notification path. The conversation it landed in is
 *   returned so the coordinator takes the code only from there.
 * - {@link SlackReloginDmService.ownerDmScope}: whether an inbound message is
 *   the owner writing in their DM with the orc's bot / the master bot
 *   (`orc`) or with another agent's bot (`agent`), so the Slack bridge may
 *   offer it to the re-login coordinator before anything else (logging,
 *   thread store, orc). This runs in the backend: it works with no agent
 *   awake.
 * - An owner-requested login (「重新登录 claude」) answers in the conversation
 *   and thread it was asked in, under the bot that conversation belongs to
 *   ({@link ReloginReplyTarget}).
 *
 * @module services/slack/slack-relogin-dm.service
 */

import type { SlackBlock, SlackIncomingMessage, SlackInteractionEvent, SlackNotification, SlackOutgoingMessage } from '../../types/slack.types.js';
import type { SlackConfig } from '../../types/slack.types.js';
import { isSlackOwner } from './slack-owner-check.js';
import type {
	HarnessReloginService,
	OwnerReplyScope,
	ReloginDelivery,
	ReloginOwnerNotifier,
	ReloginReplyTarget,
} from '../harness/harness-relogin.service.js';
import { parseMachinePickerInteraction } from '../harness/machine-routing.utils.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { ORCHESTRATOR_SESSION_NAME, OWNER_POINTER_CONSTANTS, SLACK_THREAD_CONTEXT_CONSTANTS } from '../../constants.js';

/** Prefix of Slack direct-message channel ids. */
const DM_CHANNEL_PREFIX = 'D';

/** The slice of SlackService this adapter uses. */
export interface ReloginDmSlackApi {
	isConnected(): boolean;
	getOwnerUserId: (() => string | null) | null;
	/** Slack config, for the owner check when no installer is known */
	getConfig?(): SlackConfig | null;
	isAgentOwnedConversation: ((channelId: string) => boolean) | null;
	openDirectMessage(userId: string, botToken?: string): Promise<string>;
	sendMessage(message: SlackOutgoingMessage): Promise<string>;
	updateMessage?(channelId: string, messageTs: string, text: string, blocks?: SlackBlock[]): Promise<void>;
	getBotToken?(): string | null;
	sendNotification(notification: SlackNotification): Promise<unknown>;
}

/**
 * Escape the three characters Slack reserves in message text. Slack still
 * auto-links a bare URL and decodes `&amp;` in its target, so an OAuth URL
 * full of `&` stays intact.
 *
 * @param text - Plain message text
 * @returns Text safe for `chat.postMessage`
 */
export function escapeSlackText(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Resolves an agent's own Slack bot token (null when it has no bot). */
export type AgentBotTokenResolver = (agentSession: string) => string | null;

/** DMs the owner for the re-login coordinator and recognises their replies. */
export class SlackReloginDmService implements ReloginOwnerNotifier {
	private readonly logger: ComponentLogger;
	/** DM channel the last re-login message went to */
	private dmChannelId: string | null = null;

	/**
	 * @param getSlack - Slack service accessor (resolved per call; the connection can come up late)
	 * @param now - Clock
	 * @param getAgentBotToken - Bot token of an agent's own Slack app (for answering in the orc's DM)
	 */
	constructor(
		private readonly getSlack: () => ReloginDmSlackApi,
		private readonly now: () => Date = () => new Date(),
		private readonly getAgentBotToken: AgentBotTokenResolver = () => null,
	) {
		this.logger = LoggerService.getInstance().createComponentLogger('SlackReloginDm');
	}

	/**
	 * Whether Slack is connected, so a DM can go out now.
	 *
	 * @returns True when connected
	 */
	isAvailable(): boolean {
		try {
			return this.getSlack().isConnected();
		} catch {
			return false;
		}
	}

	/**
	 * Where to answer a message: its conversation and thread, and the agent
	 * whose bot owns the conversation (for the orc's own-bot DM).
	 *
	 * @param message - Inbound Slack message
	 * @returns Reply target
	 */
	replyTargetOf(message: SlackIncomingMessage): ReloginReplyTarget {
		const threadTs = message.threadTs || message.ts;
		return {
			channelId: message.channelId,
			...(threadTs ? { threadTs } : {}),
			...(message.agentSession ? { agentSession: message.agentSession } : {}),
			...(message.ts ? { messageTs: message.ts } : {}),
		};
	}

	/**
	 * DM the owner. Never logs the text.
	 *
	 * Without a target the DM goes to the owner's DM with **this machine's
	 * own orchestrator bot** ("Crewly Orc (<machine>)") when it is installed:
	 * Cloud routes a reply there back to this machine (rule 1, the agent's
	 * app), whereas a reply in the shared master-bot DM goes to the account's
	 * primary machine — on a second machine the owner's `login` / code would
	 * never arrive. The master-bot DM is the fallback, then the
	 * owner-notification path.
	 *
	 * @param text - Message (plain text with Slack mrkdwn emphasis; escaped here unless `raw`)
	 * @param target - Conversation to answer in; absent/unusable = this machine's DM with the owner
	 * @param opts - `title` of the owner-notification fallback (default "Sign-in needed",
	 *   the re-login's own); `raw`: the text is Slack mrkdwn already (links
	 *   `<url|label>` included) and is sent as is
	 * @returns Where it was delivered, true when delivered somewhere unknown, false when not
	 */
	async sendToOwner(text: string, target?: ReloginReplyTarget | null, opts: { title?: string; raw?: boolean } = {}): Promise<ReloginDelivery> {
		return (await this.sendToOwnerTracked(text, target, opts)).delivery;
	}

	/**
	 * Send a DM to the owner and report the posted message's Slack timestamp
	 * (null when it went into an existing thread or through the notification
	 * path), so a reply in its thread can be told from a reply elsewhere.
	 *
	 * @param text - Slack mrkdwn text
	 * @param target - Conversation to answer in; absent = this machine's own DM with the owner
	 * @param opts - Notification title / skip escaping
	 * @returns The delivery and the message timestamp
	 */
	async sendToOwnerTracked(
		text: string,
		target?: ReloginReplyTarget | null,
		opts: { title?: string; raw?: boolean } = {},
	): Promise<{ delivery: ReloginDelivery; messageTs: string | null }> {
		const tracked = (delivery: ReloginDelivery, ts?: unknown): { delivery: ReloginDelivery; messageTs: string | null } => ({
			delivery,
			messageTs: typeof ts === 'string' && ts ? ts : null,
		});
		const slack = this.getSlack();
		if (!slack.isConnected()) return tracked(false);
		const escaped = opts.raw ? text : escapeSlackText(text);
		if (target && (await this.sendToTarget(slack, escaped, target))) return tracked(target);
		const ownerId = slack.getOwnerUserId?.() ?? null;
		if (ownerId) {
			const orcToken = this.getAgentBotToken(ORCHESTRATOR_SESSION_NAME);
			if (orcToken) {
				try {
					const channelId = await slack.openDirectMessage(ownerId, orcToken);
					const ts = await slack.sendMessage({ channelId, text: escaped, botToken: orcToken, unfurlLinks: false, unfurlMedia: false, skipChatV2Mirror: true });
					return tracked({ channelId, agentSession: ORCHESTRATOR_SESSION_NAME }, ts);
				} catch (error) {
					this.logger.warn("Could not DM the owner from this machine's orchestrator bot; using the master bot", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			try {
				const channelId = await slack.openDirectMessage(ownerId);
				const ts = await slack.sendMessage({ channelId, text: escaped, unfurlLinks: false, unfurlMedia: false, skipChatV2Mirror: true });
				this.dmChannelId = channelId;
				return tracked({ channelId }, ts);
			} catch (error) {
				this.logger.warn('Could not DM the owner directly; using the owner-notification path', {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		try {
			await slack.sendNotification({ type: 'agent_error', title: opts.title ?? 'Sign-in needed', message: escaped, urgency: 'high', timestamp: this.now().toISOString() });
			return tracked(true);
		} catch (error) {
			this.logger.warn('Could not send the re-login message to the owner', { error: error instanceof Error ? error.message : String(error) });
			return tracked(false);
		}
	}

	/**
	 * Post into a specific conversation (the thread the owner asked in).
	 *
	 * @param slack - Slack API
	 * @param escaped - Escaped text
	 * @param target - Conversation, thread and owning agent
	 * @returns True when posted
	 */
	private async sendToTarget(slack: ReloginDmSlackApi, escaped: string, target: ReloginReplyTarget): Promise<boolean> {
		// A DM with an agent's own bot is only reachable with that bot's token.
		const botToken = target.agentSession ? this.getAgentBotToken(target.agentSession) : null;
		if (target.agentSession && !botToken) return false;
		try {
			await slack.sendMessage({
				channelId: target.channelId,
				text: escaped,
				...(target.threadTs ? { threadTs: target.threadTs } : {}),
				...(botToken ? { botToken } : {}),
				unfurlLinks: false,
				unfurlMedia: false,
				skipChatV2Mirror: true,
			});
			return true;
		} catch (error) {
			this.logger.warn('Could not answer in the conversation the login was asked in; using the owner DM', {
				channelId: target.channelId,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	}

	/**
	 * Which of the owner's DMs a message is in, for the re-login:
	 * - `orc`: their DM with the master bot (the DM the re-login messages went
	 *   to, when known) or with the orchestrator's own bot, where they talk to
	 *   the orc;
	 * - `agent`: their DM with another agent's own bot (e.g. answering the
	 *   watchdog's "Ella hasn't replied: Claude Code is signed out. Reply
	 *   `login`" note there) — only replies that belong to a login are taken
	 *   from it;
	 * - null: not an owner DM (a channel, another user, an agent's post).
	 *
	 * @param message - Inbound Slack message
	 * @returns The scope, or null
	 */
	ownerDmScope(message: SlackIncomingMessage): OwnerReplyScope | null {
		if (message.authorAgentSession || message.handoffTo) return null;
		if (!message.channelId?.startsWith(DM_CHANNEL_PREFIX)) return null;
		const slack = this.getSlack();
		const ownerId = slack.getOwnerUserId?.() ?? null;
		if (!isSlackOwner(message.userId, slack.getConfig?.(), ownerId)) return null;
		// The owner's DM with the orc's own bot: where they talk to the orc
		// (2026-09-26: 「帮我重新登陆claude code」 was written there).
		if (message.agentSession) return message.agentSession === ORCHESTRATOR_SESSION_NAME ? 'orc' : 'agent';
		if (slack.isAgentOwnedConversation?.(message.channelId)) return null;
		if (this.dmChannelId && message.channelId !== this.dmChannelId) return null;
		return 'orc';
	}

	/**
	 * Whether a message is the owner writing in one of their DMs the re-login
	 * listens to (see {@link ownerDmScope}).
	 *
	 * @param message - Inbound Slack message
	 * @returns True for the owner's DM reply
	 */
	isOwnerDmReply(message: SlackIncomingMessage): boolean {
		return this.ownerDmScope(message) !== null;
	}

	/**
	 * Post an interactive Block Kit message (e.g. machine picker buttons/dropdown)
	 * into the target conversation or owner DM.
	 */
	async sendBlocksToOwner(
		text: string,
		blocks: SlackBlock[],
		target?: ReloginReplyTarget | null,
	): Promise<{ channelId: string; messageTs: string } | null> {
		const slack = this.getSlack();
		if (!slack.isConnected()) return null;
		const escaped = escapeSlackText(text);
		if (target) {
			const botToken = target.agentSession ? this.getAgentBotToken(target.agentSession) : null;
			if (!target.agentSession || botToken) {
				try {
					const ts = await slack.sendMessage({
						channelId: target.channelId,
						text: escaped,
						blocks,
						...(target.threadTs ? { threadTs: target.threadTs } : {}),
						...(botToken ? { botToken } : {}),
						unfurlLinks: false,
						unfurlMedia: false,
						skipChatV2Mirror: true,
					});
					if (typeof ts === 'string' && ts) {
						return { channelId: target.channelId, messageTs: ts };
					}
				} catch (error) {
					this.logger.warn('Could not post Block Kit picker to target', {
						channelId: target.channelId,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
		const ownerId = slack.getOwnerUserId?.() ?? null;
		if (!ownerId) return null;
		try {
			const channelId = await slack.openDirectMessage(ownerId);
			const ts = await slack.sendMessage({
				channelId,
				text: escaped,
				blocks,
				unfurlLinks: false,
				unfurlMedia: false,
				skipChatV2Mirror: true,
			});
			this.dmChannelId = channelId;
			return typeof ts === 'string' && ts ? { channelId, messageTs: ts } : null;
		} catch (error) {
			this.logger.warn('Could not post Block Kit picker to owner DM', {
				error: error instanceof Error ? error.message : String(error),
			});
			return null;
		}
	}

	/**
	 * Replace an interactive picker message with a plain status line once clicked.
	 */
	async updateOwnerMessage(channelId: string, messageTs: string, text: string): Promise<void> {
		const slack = this.getSlack();
		if (!slack.isConnected() || typeof slack.updateMessage !== 'function') return;
		try {
			await slack.updateMessage(channelId, messageTs, escapeSlackText(text), []);
		} catch (error) {
			this.logger.debug('Could not update picker message (non-fatal)', {
				channelId,
				messageTs,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * Fetch the root message text of a Slack thread so multi-machine routing can
	 * identify which machine posted the notice (e.g. `Machine: DESKTOP-RIG1SOO`).
	 */
	async readThreadRootText(channelId: string, threadTs: string): Promise<string | null> {
		const slack = this.getSlack();
		const botToken = slack.getBotToken?.() ?? null;
		const orcToken = this.getAgentBotToken(ORCHESTRATOR_SESSION_NAME);
		const tokens = [...new Set([botToken, orcToken].filter((t): t is string => Boolean(t)))];
		if (tokens.length === 0) return null;
		const query = new URLSearchParams({
			channel: channelId,
			ts: threadTs,
			oldest: threadTs,
			latest: threadTs,
			inclusive: 'true',
			limit: '1',
		});
		for (const token of tokens) {
			try {
				const res = await fetch(`${SLACK_THREAD_CONTEXT_CONSTANTS.API_BASE_URL}/conversations.replies?${query.toString()}`, {
					headers: { Authorization: `Bearer ${token}` },
					signal: AbortSignal.timeout(OWNER_POINTER_CONSTANTS.FETCH_TIMEOUT_MS),
				});
				const body = (await res.json()) as { ok?: boolean; messages?: Array<{ ts?: string; text?: string; blocks?: unknown[] }> };
				if (body.ok && Array.isArray(body.messages) && body.messages.length > 0) {
					const root = body.messages[0];
					const parts: string[] = [];
					if (typeof root.text === 'string' && root.text.trim()) parts.push(root.text);
					if (Array.isArray(root.blocks)) {
						for (const block of root.blocks) {
							const b = block as { text?: { text?: string }; elements?: Array<{ text?: string }> };
							if (typeof b?.text?.text === 'string') parts.push(b.text.text);
							if (Array.isArray(b?.elements)) {
								for (const el of b.elements) {
									if (typeof el?.text === 'string') parts.push(el.text);
								}
							}
						}
					}
					return parts.length > 0 ? parts.join('\n') : null;
				}
			} catch {
				// Try next token
			}
		}
		return null;
	}
}

/**
 * Subscribe the harness relogin service to Slack `interaction` events so
 * machine-picker buttons and dropdowns work across both Cloud and Socket Mode.
 */
export function attachMachinePickerSlackListener(
	slack: {
		on(event: 'interaction', listener: (ev: SlackInteractionEvent) => void): unknown;
		off(event: 'interaction', listener: (ev: SlackInteractionEvent) => void): unknown;
		getOwnerUserId?: (() => string | null) | null;
		getConfig?(): SlackConfig | null;
	},
	relogin: Pick<HarnessReloginService, 'handleMachinePickerChoice'>,
	messageRouter: { handleMachinePickerChoice(interaction: NonNullable<ReturnType<typeof parseMachinePickerInteraction>>): Promise<boolean> } | null = null,
): () => void {
	const onInteraction = (event: SlackInteractionEvent): void => {
		const parsed = parseMachinePickerInteraction(event.payload);
		if (!parsed) return;
		const ownerId = slack.getOwnerUserId?.() ?? null;
		if (!isSlackOwner(parsed.userId, slack.getConfig?.(), ownerId)) return;
		void relogin
			.handleMachinePickerChoice(parsed)
			.then((taken) => (taken ? true : messageRouter?.handleMachinePickerChoice(parsed)))
			.catch(() => undefined);
	};
	slack.on('interaction', onInteraction);
	return () => {
		slack.off('interaction', onInteraction);
	};
}

/** The slice of the orc's turn origin the reply-target resolver reads. */
export interface OrcTurnOriginLike {
	conversationId: string;
	slackChannelId?: string;
	slackThreadTs?: string;
}

/** Link between a chat-v2 DM channel and a Slack DM with an agent's bot. */
export interface AgentDmLinkLike {
	agentSession: string;
	slackChannelId: string;
	replyThreadTs?: string;
}

/**
 * Where the orchestrator's current conversation is on Slack — the answer
 * target for a login the orc starts with its `harness-login` skill, so the
 * link lands in the thread the owner asked in.
 *
 * @param origin - The orc's fresh turn origin, if any
 * @param agentDm - Lookups into the agent-DM links (orc bot DM ↔ chat channel)
 * @returns The Slack target, or null (then the master-bot DM is used)
 */
export function resolveOrcTurnReplyTarget(
	origin: OrcTurnOriginLike | undefined,
	agentDm: {
		findBySlackChannelId(slackChannelId: string): AgentDmLinkLike | null;
		findByChatChannelId(chatChannelId: string): AgentDmLinkLike | null;
	} | null,
): ReloginReplyTarget | null {
	if (!origin) return null;
	if (origin.slackChannelId) {
		if (!origin.slackChannelId.startsWith(DM_CHANNEL_PREFIX)) return null;
		const link = agentDm?.findBySlackChannelId(origin.slackChannelId) ?? null;
		return {
			channelId: origin.slackChannelId,
			...(origin.slackThreadTs ? { threadTs: origin.slackThreadTs } : {}),
			...(link ? { agentSession: link.agentSession } : {}),
		};
	}
	const link = agentDm?.findByChatChannelId(origin.conversationId) ?? null;
	if (!link) return null;
	return {
		channelId: link.slackChannelId,
		...(link.replyThreadTs ? { threadTs: link.replyThreadTs } : {}),
		agentSession: link.agentSession,
	};
}

/**
 * Build the Slack bridge's inbound interceptor for the re-login: an owner's
 * DM reply (text only) is offered to the coordinator, which consumes it only
 * when it belongs to a login (a code, the retry keyword, a reply to an
 * unrecognised screen) or asks for one (「重新登录 claude」). A consumed
 * message must not be logged, stored or forwarded to the orchestrator.
 *
 * @param dm - Owner-DM recogniser
 * @param coordinator - Re-login coordinator
 * @returns Interceptor: true when the message was consumed
 *
 * @example
 * ```ts
 * bridge.setInboundInterceptor(createReloginReplyInterceptor(dm, getHarnessReloginService()));
 * ```
 */
export function createReloginReplyInterceptor(
	dm: Pick<SlackReloginDmService, 'ownerDmScope' | 'replyTargetOf'>,
	coordinator: Pick<HarnessReloginService, 'handleOwnerReply'>,
): (message: SlackIncomingMessage) => boolean {
	return (message) => {
		if (message.hasFiles || !message.text) return false;
		const scope = dm.ownerDmScope(message);
		if (!scope) return false;
		return coordinator.handleOwnerReply(message.text, dm.replyTargetOf(message), scope);
	};
}

/**
 * Build the Slack bridge's last interceptor: an ordinary message the owner
 * wrote in the DM they share with every machine of the account is offered to
 * the machine routing, which asks which machine it is for.
 *
 * @param dm - Owner-DM recogniser
 * @param router - The machine routing
 * @returns Interceptor: true when the routing took the message
 */
export function createOwnerMessageRoutingInterceptor(
	dm: Pick<SlackReloginDmService, 'ownerDmScope' | 'replyTargetOf'>,
	router: { intercept(message: SlackIncomingMessage, target: ReloginReplyTarget): boolean },
): (message: SlackIncomingMessage) => boolean {
	return (message) => {
		if (message.routedDelivery || dm.ownerDmScope(message) !== 'orc') return false;
		return router.intercept(message, dm.replyTargetOf(message));
	};
}

/**
 * Build the inbound interceptor for the one-time runtime consent (Claude
 * Code's Bypass Permissions mode): an owner's DM (text only) is offered to
 * the consent service, which consumes it only while its question is open and
 * the message answers it (`accept bypass` / `decline bypass`).
 *
 * @param dm - Owner-DM recogniser
 * @param consent - Runtime consent service
 * @returns Interceptor: true when the message was consumed
 *
 * @example
 * ```ts
 * const consent = createConsentReplyInterceptor(dm, getRuntimeConsentService());
 * bridge.setInboundInterceptor((m) => consent(m) || relogin(m));
 * ```
 */
export function createConsentReplyInterceptor(
	dm: Pick<SlackReloginDmService, 'ownerDmScope' | 'replyTargetOf'>,
	consent: { handleOwnerReply(text: string, target: ReloginReplyTarget | null, inThread: boolean): boolean },
): (message: SlackIncomingMessage) => boolean {
	return (message) => {
		if (message.hasFiles || !message.text) return false;
		if (!dm.ownerDmScope(message)) return false;
		// `replyTargetOf` gives a top-level message its own timestamp as the thread; say which it was.
		const inThread = Boolean(message.threadTs) && message.threadTs !== message.ts;
		return consent.handleOwnerReply(message.text, dm.replyTargetOf(message), inThread);
	};
}
