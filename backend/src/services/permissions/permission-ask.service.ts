/**
 * Answering an agent's permission prompt from a decision card
 * (specs/2026-12-22-agent-permission-levels.md).
 *
 * An agent at an asking permission level stops at a dialog in its terminal
 * when it wants to push, publish, edit outside its project… A Claude Code
 * hook (`config/hooks/agent-permission/ask.sh`) calls {@link ask} while that
 * dialog is showing. This service:
 *
 * 1. lets the call through at once when the owner said "Always allow this"
 *    for it before ({@link PermissionGrantStore});
 * 2. otherwise asks the owner with a decision card (kind `tool_permission`)
 *    and holds the hook's request until the card settles — the hook then
 *    hands the answer to Claude Code and the dialog goes away;
 * 3. gives the hook up after {@link PERMISSION_ASK_CONSTANTS.HOOK_WAIT_MS}
 *    ("detached"): the dialog stays in the terminal and the card stays open.
 *    When the owner answers the card later, the answer is typed into the
 *    dialog — only if a dialog is still showing;
 * 4. withdraws the card when the hook's request ends early, because the
 *    owner answered in the terminal or the agent stopped ({@link abandon}).
 *
 * The same flow answers the agent's own multiple-choice question
 * (AskUserQuestion) when it is one single-select question.
 *
 * @module services/permissions/permission-ask.service
 */

import { brandText } from '../../../../config/brand.js';
import { randomUUID } from 'crypto';
import { DECISION_CONSTANTS, PERMISSION_ASK_CONSTANTS } from '../../constants.js';
import type { DecisionOption, OwnerDecision, ToolPermissionSubject } from '../../types/decision.types.js';
import type { PrebuiltAsk } from '../decisions/decision.service.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { detectPromptOnScreen, type WaitingKind } from '../monitoring/agent-attention.js';
import { deriveGrantRule, type PermissionGrantStore } from './permission-grants.js';
import { fingerprintToolCall, singleQuestionOf } from './permission-input.js';
import { describeToolCall, oneLine, permissionQuestion } from './permission-wording.js';

const ALLOW_KEY = 'a';
const ALWAYS_KEY = 'b';
const DENY_KEY = 'c';

/** What the hook hands back to Claude Code. */
export type PermissionAnswer =
	| { behavior: 'allow' }
	| { behavior: 'deny'; message: string }
	| { behavior: 'answer'; question: string; label: string };

/** The slice of the decision service used here. */
export interface PermissionAskDecisions {
	askPrebuilt(ask: PrebuiltAsk): Promise<OwnerDecision>;
	cancelWhere(filter: (d: OwnerDecision) => boolean, note?: string): Promise<number>;
}

/** Collaborators. */
export interface PermissionAskDeps {
	/** The decision service, once it runs */
	decisions: () => PermissionAskDecisions | null;
	/** "Always allow this" grants */
	grants: Pick<PermissionGrantStore, 'covers' | 'add'>;
	/** The agent's terminal screen as text; null when the session is gone */
	captureScreen: (agentSession: string) => string | null;
	/** Press a key in the agent's terminal */
	sendKey: (agentSession: string, key: 'enter' | 'escape') => Promise<void>;
	/** Display name of an agent ("Vera") */
	agentNameOf?: (agentSession: string) => Promise<string | undefined>;
	now?: () => number;
	logger?: ComponentLogger;
}

/** What the hook asks. */
export interface PermissionAskInput {
	/** Verified agent session of the caller */
	agentSession: string;
	/** `permission`: may the tool run. `question`: the agent's own multiple-choice question */
	kind: 'permission' | 'question';
	toolName: string;
	/** Reduced input ({@link reduceToolInput}) */
	toolInput: Record<string, unknown>;
	/** How long to wait for the owner (default {@link PERMISSION_ASK_CONSTANTS.HOOK_WAIT_MS}) */
	waitMs?: number;
	/**
	 * Aborted when the hook's request ends before an answer (the owner
	 * answered in the terminal, or the agent stopped): the card is withdrawn
	 * once nobody waits on it.
	 */
	signal?: AbortSignal;
	/** Told the ask's id once a card exists for it (for {@link PermissionAskService.abandon}) */
	onOpen?: (askId: string) => void;
}

/** One open ask: a card, and the hook requests waiting on it. */
interface OpenAsk {
	askId: string;
	agentSession: string;
	kind: 'permission' | 'question';
	fingerprint: string;
	toolName: string;
	detail: string;
	/** What "Always allow this" would store */
	rule: string | null;
	/** The agent's question and its full option labels by option key */
	question?: { text: string; labels: Map<string, string> };
	/** Set once the card exists */
	decisionId?: string;
	/** Resolves when the card exists (or could not be made) */
	ready: Promise<boolean>;
	waiters: Set<(answer: PermissionAnswer | null) => void>;
	/** The hook gave up waiting; the dialog is in the terminal and the card is still open */
	detached: boolean;
	/** Withdrawn before its card existed */
	abandoned: boolean;
	timer?: NodeJS.Timeout;
}

/** What a settled card means. */
type Outcome =
	| { type: 'allow'; always: boolean; words?: string }
	| { type: 'deny'; words?: string; reason: 'owner' | 'deadline' | 'skipped' }
	| { type: 'answer'; label: string }
	| { type: 'none' };

/**
 * Text error of anything thrown.
 *
 * @param err - Thrown value
 * @returns Message
 */
function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * Cut a card field to a length, with an ellipsis.
 *
 * @param text - Text
 * @param max - Longest result
 * @returns The text, cut
 */
function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Asks the owner about an agent's permission prompt. */
export class PermissionAskService {
	private static instance: PermissionAskService | null = null;
	private readonly logger: ComponentLogger;
	private readonly now: () => number;
	private readonly asks = new Map<string, OpenAsk>();

	constructor(private readonly deps: PermissionAskDeps) {
		this.logger = deps.logger ?? LoggerService.getInstance().createComponentLogger('PermissionAsk');
		this.now = deps.now ?? (() => Date.now());
	}

	static getInstance(): PermissionAskService | null {
		return PermissionAskService.instance;
	}

	static setInstance(instance: PermissionAskService | null): void {
		PermissionAskService.instance = instance;
	}

	/**
	 * An agent's runtime is asking for permission (or asking a question):
	 * ask the owner and wait for the answer.
	 *
	 * @param input - The tool call
	 * @returns The answer; null when there is none to give (not answered in
	 *   time, the owner cannot be asked, an unsupported question) — the
	 *   terminal dialog then handles it
	 */
	async ask(input: PermissionAskInput): Promise<PermissionAnswer | null> {
		const { agentSession, kind, toolName, toolInput } = input;
		const single = kind === 'question' ? singleQuestionOf(toolInput) : null;
		if (kind === 'question' && !single) return null;
		if (input.signal?.aborted) return null;

		if (kind === 'permission') {
			const granted = await this.deps.grants.covers(agentSession, toolName, toolInput).catch((err) => {
				this.logger.warn('Could not read the permission grants', { agentSession, error: errText(err) });
				return false;
			});
			if (granted) {
				this.logger.info('Permission ask covered by a grant', { agentSession, tool: toolName });
				return { behavior: 'allow' };
			}
		}

		const fingerprint = fingerprintToolCall(`${kind}:${toolName}`, toolInput);
		// A new prompt means the agent is past any other dialog it was left
		// with: an answer to that older card must not be typed into this one.
		await this.withdrawDetached(agentSession, fingerprint);
		// From here to `open` nothing awaits, so two requests for one call share one card.
		let ask = [...this.asks.values()].find((a) => a.agentSession === agentSession && a.fingerprint === fingerprint && !a.abandoned);
		if (ask) {
			this.logger.info('Permission asked again while its card is open — waiting on that card', { agentSession, askId: ask.askId });
		} else {
			const decisions = this.deps.decisions();
			if (!decisions) return null;
			ask = this.open(decisions, input, fingerprint, single);
		}

		const waiting = this.wait(ask, input);
		if (!(await ask.ready)) return null;
		input.onOpen?.(ask.askId);
		return waiting;
	}

	/**
	 * The hook's request for an ask ended without an answer and before the
	 * wait ran out: the owner answered in the terminal, or the agent stopped.
	 * The card is withdrawn; anything still waiting on it gets no answer.
	 *
	 * @param askId - The ask
	 * @returns True when there was an open ask to withdraw
	 */
	async abandon(askId: string): Promise<boolean> {
		const ask = this.asks.get(askId);
		if (!ask) return false;
		return this.withdraw(ask, "Answered in the agent's terminal, or the agent stopped.");
	}

	/**
	 * Withdraw the cards no hook is waiting on any more: after a restart the
	 * asks behind them are gone, so an answer could not reach the agent.
	 *
	 * @returns How many cards were withdrawn
	 */
	async withdrawOrphans(): Promise<number> {
		const decisions = this.deps.decisions();
		if (!decisions) return 0;
		const known = new Set([...this.asks.values()].map((a) => a.askId));
		return decisions
			.cancelWhere((d) => d.kind === 'tool_permission' && !known.has(d.permission?.askId ?? ''), brandText('Crewly restarted — answer in the agent\'s terminal, or it will ask again.'))
			.catch((err) => {
				this.logger.warn('Could not withdraw old permission cards', { error: errText(err) });
				return 0;
			});
	}

	/**
	 * A permission card settled (button, reaction, reply, dashboard,
	 * deadline, skip or withdrawal).
	 *
	 * @param decision - The settled decision
	 * @returns Note for the agent, or null
	 */
	async onSettled(decision: OwnerDecision): Promise<string | null> {
		const subject = decision.permission;
		if (decision.kind !== 'tool_permission' || !subject) return null;
		const ask = this.asks.get(subject.askId);
		const outcome = this.outcomeOf(decision, ask);
		if (!ask) {
			// Asked before a restart, or already withdrawn: nothing here knows
			// which dialog (if any) the terminal shows, so no key is pressed.
			if (outcome.type !== 'none') this.logger.info('Permission card settled with no ask behind it — nothing typed', { decisionId: decision.id, agentSession: subject.agentSession });
			return outcome.type === 'deny' && outcome.reason === 'owner' ? this.denyNote(subject.detail || subject.what, outcome) : null;
		}
		this.close(ask);

		if (outcome.type === 'allow' && outcome.always && ask.rule) {
			try {
				await this.deps.grants.add(ask.agentSession, ask.toolName, ask.rule);
				this.logger.info('Permission grant stored', { agentSession: ask.agentSession, tool: ask.toolName });
			} catch (err) {
				this.logger.warn('Could not store the permission grant — allowed this once', { agentSession: ask.agentSession, error: errText(err) });
			}
		}

		const answer = this.answerOf(outcome, ask);
		if (ask.waiters.size > 0) {
			this.resolveWaiters(ask, answer);
			this.logger.info('Permission answered through the hook', { askId: ask.askId, agentSession: ask.agentSession, outcome: outcome.type });
			// The hook result carries the answer; only the owner's extra words need a note.
			return outcome.type === 'allow' && outcome.words ? `[PERMISSION] The owner allowed this and added: "${outcome.words}"` : null;
		}
		if (!ask.detached || outcome.type === 'none') return null;
		return this.answerInTerminal(ask, outcome);
	}

	// ---------------------------------------------------------------------
	// Opening and waiting
	// ---------------------------------------------------------------------

	/**
	 * Register an ask and start posting its card.
	 *
	 * @param decisions - The decision service
	 * @param input - The tool call
	 * @param fingerprint - Its fingerprint
	 * @param single - The agent's question (kind `question`)
	 * @returns The ask (its card is on the way)
	 */
	private open(decisions: PermissionAskDecisions, input: PermissionAskInput, fingerprint: string, single: ReturnType<typeof singleQuestionOf>): OpenAsk {
		const wording = single ? { what: 'ask a question', detail: oneLine(single.question) } : describeToolCall(input.toolName, input.toolInput);
		const ask: OpenAsk = {
			askId: randomUUID(),
			agentSession: input.agentSession,
			kind: input.kind,
			fingerprint,
			toolName: input.toolName,
			detail: wording.detail || wording.what,
			rule: single ? null : deriveGrantRule(input.toolName, input.toolInput),
			...(single ? { question: { text: single.question, labels: new Map(single.options.map((o, i) => [String.fromCharCode(97 + i), o.label])) } } : {}),
			ready: Promise.resolve(false),
			waiters: new Set(),
			detached: false,
			abandoned: false,
		};
		this.asks.set(ask.askId, ask);
		ask.ready = this.postCard(decisions, ask, wording, single).then(
			(decisionId) => {
				ask.decisionId = decisionId;
				if (ask.abandoned) {
					void this.withdraw(ask, "Answered in the agent's terminal, or the agent stopped.");
					return false;
				}
				if (ask.kind === 'question') this.withdrawBeforeDeadline(ask);
				return true;
			},
			(err) => {
				// Includes a question the owner skipped before: the terminal dialog handles it.
				this.logger.warn('Could not ask the owner about a permission prompt', { agentSession: ask.agentSession, tool: ask.toolName, error: errText(err) });
				this.close(ask);
				this.resolveWaiters(ask, null);
				return false;
			},
		);
		return ask;
	}

	/**
	 * Post the card of an ask.
	 *
	 * @param decisions - The decision service
	 * @param ask - The ask
	 * @param wording - What it is about
	 * @param single - The agent's question (kind `question`)
	 * @returns The decision id
	 */
	private async postCard(
		decisions: PermissionAskDecisions,
		ask: OpenAsk,
		wording: { what: string; detail: string },
		single: ReturnType<typeof singleQuestionOf>,
	): Promise<string> {
		const C = PERMISSION_ASK_CONSTANTS;
		const agentName = (await this.deps.agentNameOf?.(ask.agentSession).catch(() => undefined)) ?? ask.agentSession;
		const subject: ToolPermissionSubject = {
			agentSession: ask.agentSession,
			agentName,
			askId: ask.askId,
			tool: ask.toolName,
			what: wording.what,
			detail: wording.detail,
			...(single ? { question: true } : {}),
		};
		const deadline = new Date(this.now() + C.DEADLINE_MS);
		let prebuilt: PrebuiltAsk;
		if (single) {
			const options: DecisionOption[] = single.options.map((o, i) => ({
				key: String.fromCharCode(97 + i),
				label: clip(oneLine(o.label, C.MAX_QUESTION_CHARS), DECISION_CONSTANTS.OPTION_LABEL_MAX_CHARS),
				...(o.description ? { detail: clip(oneLine(o.description, C.MAX_QUESTION_CHARS), DECISION_CONSTANTS.OPTION_DETAIL_MAX_CHARS) } : {}),
			}));
			prebuilt = {
				kind: 'tool_permission',
				asker: ask.agentSession,
				title: `${agentName} has a question`,
				question: clip(oneLine(single.question, C.MAX_QUESTION_CHARS), DECISION_CONSTANTS.QUESTION_MAX_CHARS),
				options,
				// Never an option: nothing is picked for the owner at the deadline.
				defaultKey: DECISION_CONSTANTS.WAIT_DEFAULT,
				deadline,
				permission: subject,
			};
		} else {
			const options: DecisionOption[] = [
				{ key: ALLOW_KEY, label: C.ALLOW_ONCE_LABEL, detail: 'do exactly this, once' },
				...(ask.rule ? [{ key: ALWAYS_KEY, label: C.ALWAYS_LABEL, detail: clip(`no more asking for: ${ask.rule}`, DECISION_CONSTANTS.OPTION_DETAIL_MAX_CHARS) }] : []),
				{ key: DENY_KEY, label: C.DENY_LABEL },
			];
			prebuilt = {
				kind: 'tool_permission',
				asker: ask.agentSession,
				title: `${agentName} is waiting for your OK`,
				question: clip(permissionQuestion(agentName, wording), DECISION_CONSTANTS.QUESTION_MAX_CHARS),
				options,
				defaultKey: DENY_KEY,
				yesKey: ALLOW_KEY,
				deadline,
				permission: subject,
			};
		}
		const decision = await decisions.askPrebuilt(prebuilt);
		this.logger.info('Asked the owner about a permission prompt', { askId: ask.askId, decisionId: decision.id, agentSession: ask.agentSession, tool: ask.toolName, posted: !!decision.card });
		return decision.id;
	}

	/**
	 * Wait on an ask's card for one hook request.
	 *
	 * @param ask - The ask
	 * @param input - The request (wait time, abort signal)
	 * @returns The answer, or null when the wait ran out or the request ended
	 */
	private wait(ask: OpenAsk, input: PermissionAskInput): Promise<PermissionAnswer | null> {
		const waitMs = input.waitMs ?? PERMISSION_ASK_CONSTANTS.HOOK_WAIT_MS;
		ask.detached = false;
		return new Promise((resolve) => {
			let done = false;
			const finish = (answer: PermissionAnswer | null): void => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				input.signal?.removeEventListener('abort', onAbort);
				ask.waiters.delete(finish);
				resolve(answer);
			};
			const onAbort = (): void => {
				finish(null);
				if (ask.waiters.size > 0 || !this.asks.has(ask.askId)) return;
				// A request that ends before its card exists is remembered; the card is withdrawn when it appears.
				if (!ask.decisionId) ask.abandoned = true;
				else void this.withdraw(ask, "Answered in the agent's terminal, or the agent stopped.");
			};
			const timer = setTimeout(() => {
				finish(null);
				if (ask.waiters.size === 0 && this.asks.has(ask.askId)) {
					ask.detached = true;
					this.logger.info('Permission ask detached — the card stays open, the dialog is in the terminal', { askId: ask.askId, agentSession: ask.agentSession });
				}
			}, waitMs);
			timer.unref?.();
			ask.waiters.add(finish);
			input.signal?.addEventListener('abort', onAbort, { once: true });
			// The request may have ended while the grants were read.
			if (input.signal?.aborted) onAbort();
		});
	}

	/**
	 * Withdraw a question's card just before its deadline.
	 *
	 * @param ask - The ask
	 */
	private withdrawBeforeDeadline(ask: OpenAsk): void {
		const C = PERMISSION_ASK_CONSTANTS;
		ask.timer = setTimeout(() => {
			void this.withdraw(ask, "No answer in time — the question is still open in the agent's terminal.");
		}, C.DEADLINE_MS - C.QUESTION_WITHDRAW_LEAD_MS);
		ask.timer.unref?.();
	}

	/**
	 * Withdraw this agent's detached asks.
	 *
	 * @param agentSession - The agent
	 * @param exceptFingerprint - The call being asked again, whose card stays
	 */
	private async withdrawDetached(agentSession: string, exceptFingerprint: string): Promise<void> {
		for (const ask of [...this.asks.values()]) {
			if (ask.agentSession === agentSession && ask.fingerprint !== exceptFingerprint && ask.detached && ask.waiters.size === 0) {
				await this.withdraw(ask, 'The agent moved on (answered in its terminal).');
			}
		}
	}

	/**
	 * Forget an ask and withdraw its card.
	 *
	 * @param ask - The ask
	 * @param note - Why, shown on the card
	 * @returns True when a card was withdrawn or will be
	 */
	private async withdraw(ask: OpenAsk, note: string): Promise<boolean> {
		if (!ask.decisionId) {
			// Its card is still being posted: withdrawn when it exists.
			ask.abandoned = true;
			this.resolveWaiters(ask, null);
			return true;
		}
		this.close(ask);
		this.resolveWaiters(ask, null);
		const decisionId = ask.decisionId;
		try {
			await this.deps.decisions()?.cancelWhere((d) => d.id === decisionId, note);
			this.logger.info('Permission card withdrawn', { askId: ask.askId, decisionId, agentSession: ask.agentSession });
		} catch (err) {
			this.logger.warn('Could not withdraw a permission card', { decisionId, error: errText(err) });
		}
		return true;
	}

	/**
	 * Forget an ask (its card settled or is being withdrawn).
	 *
	 * @param ask - The ask
	 */
	private close(ask: OpenAsk): void {
		this.asks.delete(ask.askId);
		if (ask.timer) clearTimeout(ask.timer);
	}

	/**
	 * Answer every hook request waiting on an ask.
	 *
	 * @param ask - The ask
	 * @param answer - The answer (null: none)
	 */
	private resolveWaiters(ask: OpenAsk, answer: PermissionAnswer | null): void {
		for (const waiter of [...ask.waiters]) waiter(answer);
	}

	// ---------------------------------------------------------------------
	// Reading a settled card
	// ---------------------------------------------------------------------

	/**
	 * What a settled card means for its ask.
	 *
	 * @param d - The settled decision
	 * @param ask - Its ask, when still known
	 * @returns The outcome (`none`: nothing was decided)
	 */
	private outcomeOf(d: OwnerDecision, ask: OpenAsk | undefined): Outcome {
		const words = (d.answerText ?? d.ownerWords)?.replace(/\s+/g, ' ').trim() || undefined;
		const isQuestion = d.permission?.question === true;
		if (isQuestion) {
			if (d.status !== 'resolved') return { type: 'none' };
			// The full label when the ask is known (the card's may be cut); the owner's own words otherwise.
			const label = d.chosenKey ? (ask?.question?.labels.get(d.chosenKey) ?? d.options.find((o) => o.key === d.chosenKey)?.label) : d.answerText?.trim();
			return label ? { type: 'answer', label } : { type: 'none' };
		}
		if (d.status === 'defaulted') return { type: 'deny', reason: 'deadline' };
		if (d.status === 'skipped') return { type: 'deny', reason: 'skipped' };
		if (d.status !== 'resolved') return { type: 'none' };
		if (d.chosenKey === ALLOW_KEY || d.chosenKey === ALWAYS_KEY) {
			return { type: 'allow', always: d.chosenKey === ALWAYS_KEY, ...(d.ownerWords && words ? { words } : {}) };
		}
		// "Don't allow", or words that chose nothing: never a yes.
		return { type: 'deny', reason: 'owner', ...(words ? { words } : {}) };
	}

	/**
	 * The hook answer of an outcome.
	 *
	 * @param outcome - What the card means
	 * @param ask - The ask
	 * @returns The answer, or null for none
	 */
	private answerOf(outcome: Outcome, ask: OpenAsk): PermissionAnswer | null {
		switch (outcome.type) {
			case 'allow':
				return { behavior: 'allow' };
			case 'deny':
				return { behavior: 'deny', message: this.denyMessage(outcome) };
			case 'answer':
				return ask.question ? { behavior: 'answer', question: ask.question.text, label: outcome.label } : null;
			default:
				return null;
		}
	}

	/**
	 * What the agent reads as the reason its tool call was refused.
	 *
	 * @param outcome - A deny outcome
	 * @returns The message
	 */
	private denyMessage(outcome: Extract<Outcome, { type: 'deny' }>): string {
		const base =
			outcome.reason === 'deadline'
				? 'The owner did not answer in time, so the answer is no.'
				: outcome.reason === 'skipped'
					? 'The owner skipped this request — drop it and do not ask again.'
					: PERMISSION_ASK_CONSTANTS.DENY_MESSAGE;
		return outcome.words ? `${base} The owner wrote: "${outcome.words}"` : base;
	}

	/**
	 * The note an agent gets when the owner said no outside the hook.
	 *
	 * @param detail - What was asked
	 * @param outcome - The deny outcome
	 * @returns The note
	 */
	private denyNote(detail: string, outcome: Extract<Outcome, { type: 'deny' }>): string {
		const lead = outcome.reason === 'deadline' ? 'The owner did not answer in time, so the answer is no' : 'The owner said not to do this';
		return `[PERMISSION] ${lead}: ${detail}. Do not work around it; say what you will do instead, or ask.${outcome.words ? ` The owner wrote: "${outcome.words}"` : ''}`;
	}

	// ---------------------------------------------------------------------
	// Terminal fallback
	// ---------------------------------------------------------------------

	/**
	 * The dialog kind showing in an agent's terminal.
	 *
	 * @param agentSession - The agent
	 * @returns The kind, or undefined when no dialog shows or the session is gone
	 */
	private promptShowing(agentSession: string): WaitingKind | undefined {
		try {
			const screen = this.deps.captureScreen(agentSession);
			return screen ? detectPromptOnScreen(screen).kind : undefined;
		} catch (err) {
			this.logger.debug('Could not read the agent screen', { agentSession, error: errText(err) });
			return undefined;
		}
	}

	/**
	 * The owner answered a card whose hook already gave up: type the answer
	 * into the dialog, if one is still showing.
	 *
	 * @param ask - The detached ask
	 * @param outcome - What the owner decided
	 * @returns Note for the agent, or null
	 */
	private async answerInTerminal(ask: OpenAsk, outcome: Exclude<Outcome, { type: 'none' }>): Promise<string | null> {
		const { agentSession } = ask;
		const showing = this.promptShowing(agentSession);
		const press = async (key: 'enter' | 'escape'): Promise<boolean> => {
			try {
				await this.deps.sendKey(agentSession, key);
				return true;
			} catch (err) {
				this.logger.warn('Could not press a key in the agent terminal', { agentSession, key, error: errText(err) });
				return false;
			}
		};

		if (outcome.type === 'answer') {
			// The menu is not driven from here; it is closed and the agent reads the answer.
			if (showing === 'menu') await press('escape');
			this.logger.info('Late answer to an agent question handed over as a note', { askId: ask.askId, agentSession, menuShowing: showing === 'menu' });
			return `[ANSWER] The owner answered "${outcome.label}" to your question "${ask.question?.text ?? ask.detail}".`;
		}
		if (showing !== 'permission') {
			this.logger.info('Late permission answer, but no permission prompt is showing — nothing typed', { askId: ask.askId, agentSession, outcome: outcome.type });
			return null;
		}
		if (outcome.type === 'allow') {
			await press('enter');
			this.logger.info('Late permission answer typed into the terminal dialog', { askId: ask.askId, agentSession, key: 'enter' });
			return null;
		}
		await press('escape');
		this.logger.info('Late permission answer typed into the terminal dialog', { askId: ask.askId, agentSession, key: 'escape' });
		return this.denyNote(ask.detail, outcome);
	}
}

/**
 * The running service.
 *
 * @returns The service, or null before startup wired it
 */
export function getPermissionAsks(): PermissionAskService | null {
	return PermissionAskService.getInstance();
}
