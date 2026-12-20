/**
 * Owner approval of irreversible desktop actions.
 *
 * The computer-use skill refuses an action that looks irreversible (pressing
 * "Send", "Delete", "Pay"…) and asks here first. This service:
 *
 * 1. holds the action under CREWLY_HOME and asks the owner with the same
 *    decision card a held browser action gets (kind `browser_action`, "Let it"
 *    / "No", never auto-approved, answered from Slack or the dashboard);
 * 2. on "Let it", lets the same agent run the same action once, within
 *    {@link DESKTOP_APPROVAL_CONSTANTS.GRANT_TTL_MS};
 * 3. on "No", or no answer by the deadline, tells the agent not to do it.
 *
 * The answer lives here, not in the skill's input: an agent cannot approve
 * its own action by adding a flag to the call.
 *
 * The owner's own remote input runs the same skill. It carries a one-time
 * pass issued by the owner-only route ({@link issueOwnerPass}), so the owner
 * is not asked to approve their own click.
 *
 * @module services/desktop/desktop-approval.service
 */

import { randomBytes, randomUUID } from 'crypto';
import * as path from 'path';
import { BROWSER_APPROVAL_CONSTANTS, DESKTOP_APPROVAL_CONSTANTS } from '../../constants.js';
import type { BrowserActionSubject, DecisionOption, OwnerDecision } from '../../types/decision.types.js';
import type { PrebuiltAsk } from '../decisions/decision.service.js';
import { recordActivity } from '../activity/activity-log.service.js';
import { HeldActionStore, type HeldActionStatus, type HeldBrowserAction } from '../browser/held-action-store.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';

const APPROVE_KEY = 'a';
const REJECT_KEY = 'b';

/** The slice of the decision service used here. */
export interface DesktopApprovalDecisions {
	askPrebuilt(ask: PrebuiltAsk): Promise<OwnerDecision>;
}

/** Collaborators. */
export interface DesktopApprovalDeps {
	store: HeldActionStore;
	/** The decision service, once it runs */
	decisions: () => DesktopApprovalDecisions | null;
	/** Display name of an agent ("Vera") */
	agentNameOf?: (agentSession: string) => Promise<string | undefined>;
	now?: () => number;
	logger?: ComponentLogger;
}

/** What the skill asks about. */
export interface DesktopCheckInput {
	/** Verified agent session of the caller */
	agentSession: string;
	/** Skill action (`click-ref`, `key`…) */
	action: string;
	/** What it wants to do, e.g. `click "Send"` */
	target: string;
	/** App it is in ("Mail") */
	where?: string;
	/** Why it was held ("send") */
	matched: string;
	/** Identifies "the same action" across the refusal and the retry */
	fingerprint: string;
}

/** The answer to the skill. */
export interface DesktopCheckResult {
	/**
	 * - `allowed`: the owner said yes; run it now (the pass is spent)
	 * - `pending`: the owner has been asked and has not answered
	 * - `rejected`: the owner said no, or did not answer in time
	 * - `unavailable`: the owner could not be asked
	 */
	state: 'allowed' | 'pending' | 'rejected' | 'unavailable';
	/** Hold id */
	id?: string;
	/** Line for the agent */
	message: string;
}

/**
 * Whether a hold id belongs to a desktop action.
 *
 * @param pendingId - `BrowserActionSubject.pendingId`
 * @returns True for a desktop hold
 */
export function isDesktopHoldId(pendingId: string | undefined): boolean {
	return typeof pendingId === 'string' && pendingId.startsWith(DESKTOP_APPROVAL_CONSTANTS.ID_PREFIX);
}

// ---------------------------------------------------------------------------
// Owner passes
// ---------------------------------------------------------------------------

const ownerPasses = new Map<string, number>();

/**
 * Issue a one-time pass for one run of the skill on the owner's behalf. Only
 * owner-only routes may call this.
 *
 * @param now - Current time (ms)
 * @returns The pass, to hand to the skill in its environment
 */
export function issueOwnerPass(now: number = Date.now()): string {
	for (const [token, expires] of ownerPasses) if (expires <= now) ownerPasses.delete(token);
	const token = randomBytes(24).toString('hex');
	ownerPasses.set(token, now + DESKTOP_APPROVAL_CONSTANTS.OWNER_PASS_TTL_MS);
	return token;
}

/**
 * Spend an owner pass.
 *
 * @param token - The pass the skill sent
 * @param now - Current time (ms)
 * @returns True when it was valid (it is now spent)
 */
export function takeOwnerPass(token: string | undefined, now: number = Date.now()): boolean {
	if (!token) return false;
	const expires = ownerPasses.get(token);
	if (expires === undefined) return false;
	ownerPasses.delete(token);
	return expires > now;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * Cut a field from the skill to a safe length, on one line.
 *
 * @param value - Raw value
 * @returns Trimmed text
 */
function clean(value: string | undefined): string {
	return (value ?? '').replace(/\s+/g, ' ').trim().slice(0, DESKTOP_APPROVAL_CONSTANTS.MAX_FIELD_CHARS);
}

/** Holds irreversible desktop actions for the owner. */
export class DesktopApprovalService {
	private static instance: DesktopApprovalService | null = null;
	private readonly logger: ComponentLogger;
	private readonly now: () => number;
	private chain: Promise<unknown> = Promise.resolve();

	constructor(private readonly deps: DesktopApprovalDeps) {
		this.logger = deps.logger ?? LoggerService.getInstance().createComponentLogger('DesktopApproval');
		this.now = deps.now ?? (() => Date.now());
	}

	static getInstance(): DesktopApprovalService | null {
		return DesktopApprovalService.instance;
	}

	static setInstance(instance: DesktopApprovalService | null): void {
		DesktopApprovalService.instance = instance;
	}

	/**
	 * The store file of held desktop actions.
	 *
	 * @param crewlyHome - CREWLY_HOME
	 * @param now - Clock (tests)
	 * @returns The store
	 */
	static storeInHome(crewlyHome: string, now?: () => number): HeldActionStore {
		return new HeldActionStore(path.join(crewlyHome, DESKTOP_APPROVAL_CONSTANTS.STORE_FILENAME), now);
	}

	/**
	 * The skill is about to run an irreversible action: may it?
	 *
	 * One call at a time, so two retries cannot both spend one approval.
	 *
	 * @param input - The action
	 * @returns What the skill should do
	 */
	check(input: DesktopCheckInput): Promise<DesktopCheckResult> {
		const next = this.chain.then(
			() => this.checkNow(input),
			() => this.checkNow(input),
		);
		this.chain = next.catch(() => undefined);
		return next;
	}

	private async checkNow(raw: DesktopCheckInput): Promise<DesktopCheckResult> {
		const input: DesktopCheckInput = {
			agentSession: raw.agentSession,
			action: clean(raw.action),
			target: clean(raw.target),
			...(clean(raw.where) ? { where: clean(raw.where) } : {}),
			matched: clean(raw.matched),
			fingerprint: clean(raw.fingerprint),
		};
		const what = `${input.target}${input.where ? ` in ${input.where}` : ''}`;
		const now = this.now();
		const mine = (await this.deps.store.list((a) => a.agentSession === input.agentSession && a.fingerprint === input.fingerprint)).sort((a, b) => b.raisedAt - a.raisedAt);
		const latest = mine[0];

		if (latest?.status === 'approved' && !latest.usedAt && now - (latest.settledAt ?? 0) <= DESKTOP_APPROVAL_CONSTANTS.GRANT_TTL_MS) {
			const spent = await this.deps.store.update(latest.pendingId, (a) => (a.usedAt ? null : { usedAt: now }));
			if (spent) {
				this.logger.info('Approved desktop action let through', { pendingId: latest.pendingId, agentSession: input.agentSession });
				recordActivity({
					actor: { type: 'agent', id: input.agentSession },
					action: 'desktop.action.used',
					target: { type: 'desktop_action', id: latest.pendingId, name: what },
				});
				return { state: 'allowed', id: latest.pendingId, message: `The owner said Let it: ${what}. This pass is now spent.` };
			}
		}
		if (latest?.status === 'pending') {
			return { state: 'pending', id: latest.pendingId, message: `The owner has been asked about this (${what}) and has not answered yet. Wait for the [DESKTOP] message with their answer.` };
		}
		if (latest && (latest.status === 'rejected' || latest.status === 'timed_out') && now - (latest.settledAt ?? 0) <= DESKTOP_APPROVAL_CONSTANTS.REFUSAL_MEMORY_MS) {
			return { state: 'rejected', id: latest.pendingId, message: `The owner said No to this (${what}). Do not do it and do not work around it.` };
		}

		const decisions = this.deps.decisions();
		if (!decisions) {
			return { state: 'unavailable', message: 'The owner cannot be asked right now (decision cards are not running).' };
		}
		const agentName = (await this.deps.agentNameOf?.(input.agentSession).catch(() => undefined)) ?? input.agentSession;
		const action: HeldBrowserAction = {
			pendingId: `${DESKTOP_APPROVAL_CONSTANTS.ID_PREFIX}${randomUUID()}`,
			agentSession: input.agentSession,
			agentName,
			tool: `desktop:${input.action}`,
			description: what,
			matched: input.matched,
			target: input.target,
			...(input.where ? { where: input.where } : {}),
			raisedAt: now,
			fingerprint: input.fingerprint,
			status: 'pending',
		};
		await this.deps.store.put(action);
		try {
			const options: DecisionOption[] = [
				{ key: APPROVE_KEY, label: BROWSER_APPROVAL_CONSTANTS.APPROVE_LABEL, detail: 'do exactly this, once' },
				{ key: REJECT_KEY, label: BROWSER_APPROVAL_CONSTANTS.REJECT_LABEL, detail: "don't do it" },
			];
			const subject: BrowserActionSubject = {
				agentSession: input.agentSession,
				agentName,
				pendingId: action.pendingId,
				...(input.where ? { where: `${input.where} (this computer's screen)` } : {}),
				target: input.target,
				matched: input.matched,
			};
			const question = `${agentName} wants to ${what} on this computer's screen — it looks like ${input.matched} and can't be undone.`;
			const decision = await decisions.askPrebuilt({
				kind: 'browser_action',
				asker: input.agentSession,
				title: `Desktop · ${agentName} is waiting for your OK`,
				question: question.length > 280 ? `${question.slice(0, 279)}…` : question,
				options,
				defaultKey: REJECT_KEY,
				yesKey: APPROVE_KEY,
				deadline: new Date(now + DESKTOP_APPROVAL_CONSTANTS.DEADLINE_MS),
				sensitive: 'browser_action',
				browser: subject,
			});
			await this.deps.store.update(action.pendingId, (a) => (a.status === 'pending' ? { decisionId: decision.id } : null));
			this.logger.info('Asked the owner about a held desktop action', { pendingId: action.pendingId, decisionId: decision.id, agentSession: input.agentSession, posted: !!decision.card });
			return { state: 'pending', id: action.pendingId, message: `The owner has been asked: ${what}. Wait for the [DESKTOP] message with their answer.` };
		} catch (err) {
			await this.deps.store.settle(action.pendingId, 'dropped');
			this.logger.warn('Could not ask the owner about a desktop action', { agentSession: input.agentSession, error: err instanceof Error ? err.message : String(err) });
			return { state: 'unavailable', message: 'The owner could not be asked about this.' };
		}
	}

	/**
	 * A desktop action's card settled (button, reaction, reply, dashboard,
	 * deadline, expiry or withdrawal).
	 *
	 * @param decision - The settled decision
	 * @returns Note for the agent, or null
	 */
	async onSettled(decision: OwnerDecision): Promise<string | null> {
		const pendingId = decision.browser?.pendingId;
		if (!isDesktopHoldId(pendingId)) return null;
		let status: Exclude<HeldActionStatus, 'pending'>;
		if (decision.status === 'resolved') status = decision.chosenKey === APPROVE_KEY ? 'approved' : 'rejected';
		else if (decision.status === 'defaulted') status = 'timed_out';
		else if (decision.status === 'expired') status = 'expired';
		else if (decision.status === 'cancelled') status = 'dropped';
		else return null;
		const settled = await this.deps.store.settle(pendingId as string, status);
		if (!settled) return null;
		const what = settled.description;
		this.logger.info('Held desktop action settled', { pendingId, agentSession: settled.agentSession, status });
		recordActivity({
			actor: status === 'approved' || status === 'rejected' ? { type: 'owner' } : { type: 'system', via: status },
			action: `desktop.action.${status}`,
			target: { type: 'desktop_action', id: settled.pendingId, name: what },
			after: { status, agentSession: settled.agentSession },
		});
		await this.deps.store.prune().catch(() => 0);
		switch (status) {
			case 'approved':
				return `[DESKTOP] The owner said Let it: ${what}. Go ahead with exactly that, once — run the same computer-use call again within ${Math.round(DESKTOP_APPROVAL_CONSTANTS.GRANT_TTL_MS / 60_000)} minutes.`;
			case 'rejected':
				return `[DESKTOP] The owner said No to: ${what}. Do not do it and do not work around it. Say in the thread what you will do instead, or ask.`;
			case 'timed_out':
				return `[DESKTOP] No answer from the owner within ${Math.round(DESKTOP_APPROVAL_CONSTANTS.DEADLINE_MS / 3_600_000)} hours, so the answer is No: ${what}. Do not do it. If it is still needed later, redo the step and it will be asked again.`;
			case 'expired':
				return `[DESKTOP] Your held action (${what}) expired before the owner answered. If it is still needed, redo the step — the owner will be asked again with a new card.`;
			default:
				return null;
		}
	}
}

/**
 * The running service.
 *
 * @returns The service, or null before startup wired it
 */
export function getDesktopApprovals(): DesktopApprovalService | null {
	return DesktopApprovalService.getInstance();
}
