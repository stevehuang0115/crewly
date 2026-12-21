/**
 * Gmail Send Approval
 *
 * Puts a drafted email in front of the owner as a decision card and sends
 * it only when the owner taps Send (CREW-257,
 * specs/2026-10-06-gmail-approve-send-and-reply-wake.md).
 *
 * The send happens in exactly one place, {@link GmailSendApprovalService.onSettled},
 * which the decision service calls when an owner answer settles a
 * `gmail_send` card (button, reaction, thread reply, dashboard). Nothing an
 * agent can call reaches it, so an agent cannot approve its own mail.
 *
 * Each approval is bound to one hold (`agent:draftId`) and to a fingerprint
 * of the draft as the owner saw it. A hold settles once; a draft that was
 * edited after the card was raised is not sent, a new card is raised for the
 * edited text instead.
 *
 * @module services/google/gmail-send-approval
 */

import { createHash } from 'node:crypto';
import type { OwnerDecision, DecisionOption, GmailSendSubject } from '../../types/decision.types.js';
import type { DecisionKindHandler } from '../decisions/decision.service.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import type { GmailDraftContent, GmailSendResult } from './gmail.service.js';
import { looksLikeSecretFile } from './gmail-attachments.js';
import { clearHeldSend, getHeldSend, holdGmailSend, markSettled, updateHeldSend, wasSettled, type HeldSend } from './gmail-send-gate.js';
import { recordActivity, type ActivityActor } from '../activity/activity-log.service.js';

/** Option keys on the card. */
export const GMAIL_SEND_KEYS = { SEND: 'send', NOT_NOW: 'not_now' } as const;

/** How long the card waits before the (safe) default, Discard, applies. */
export const GMAIL_SEND_DEADLINE_MS = 24 * 60 * 60 * 1000;

/** Body characters shown on the card. */
const PREVIEW_CHARS = 700;

/** The Gmail calls the approval needs. */
export interface GmailDraftApi {
	getDraft(draftId: string): Promise<GmailDraftContent>;
	sendDraft(draftId: string): Promise<GmailSendResult>;
}

/** The decision-service surface used here. */
export interface GmailApprovalDecisions {
	askPrebuilt(ask: {
		kind: 'gmail_send';
		asker: string;
		question: string;
		options: DecisionOption[];
		defaultKey: string;
		yesKey: string;
		deadline: Date;
		sensitive: 'email';
		gmail: GmailSendSubject;
	}): Promise<OwnerDecision>;
	chooseFromDashboard(id: string, optionKey: string): Promise<OwnerDecision>;
	replyInThread?(id: string, text: string): Promise<boolean>;
	cancelWhere?(predicate: (d: OwnerDecision) => boolean, reason: string): Promise<unknown>;
}

/** Dependencies, injected so tests need no Slack or Google. */
export interface GmailSendApprovalDeps {
	/** Gmail access for the account the draft lives in */
	gmailFor: (account?: string) => GmailDraftApi;
	/** The decision service, once cards run */
	decisions: () => GmailApprovalDecisions | null;
	/** Whether a card can be posted at all */
	canAskInSlack: () => boolean;
	/** Tell the drafting agent what happened */
	tellAgent: (session: string, message: string) => Promise<unknown>;
	/** Display name for the card */
	agentNameOf?: (session: string) => Promise<string | undefined>;
	/** Called after a send so replies on the thread wake the agent */
	onSent?: (info: { threadId: string; agentSession: string; account?: string }) => Promise<void> | void;
}

/**
 * The owner behind a settled card, for the activity log: the Slack user who
 * answered and how; a deadline outcome is the system.
 *
 * @param decision - Settled decision
 * @returns Actor
 */
function decisionActor(decision: OwnerDecision): ActivityActor {
	if (decision.answeredVia === 'deadline' || decision.status === 'expired' || decision.status === 'defaulted') return { type: 'system', via: 'deadline' };
	return { type: 'owner', ...(decision.answeredBy ? { id: decision.answeredBy } : {}), ...(decision.answeredVia ? { via: decision.answeredVia } : {}) };
}

/**
 * sha256 of everything that gets sent: sender, every recipient (including
 * Bcc, a recipient the other parties never see), subject, both bodies and
 * the attachments' names and sizes. A change to any of them is a different
 * email from the one the owner approved.
 *
 * @param d - Draft content
 * @returns Hex digest
 */
export function fingerprintDraft(d: GmailDraftContent): string {
	return createHash('sha256')
		.update(JSON.stringify([d.from, d.to, d.cc, d.bcc, d.subject, d.body, d.html, d.attachments.map((a) => [a.filename, a.size])]))
		.digest('hex');
}

/**
 * The card question: who it goes to (all of them, Bcc included), what it says.
 *
 * @param agentName - Drafting agent
 * @param d - The draft
 * @returns mrkdwn
 */
export function approvalQuestion(agentName: string, d: GmailDraftContent): string {
	const body = d.body.length > PREVIEW_CHARS ? `${d.body.slice(0, PREVIEW_CHARS)}…` : d.body;
	const lines = [`Send this to ${d.to}?`, `${agentName} drafted an email and wants it sent.`];
	if (d.from) lines.push(`*From:* ${d.from}`);
	lines.push(`*To:* ${d.to}`);
	if (d.cc) lines.push(`*Cc:* ${d.cc}`);
	if (d.bcc) lines.push(`*Bcc:* ${d.bcc} _(the other recipients will not see this)_`);
	lines.push(`*Subject:* ${d.subject}`);
	if (d.attachments.length) lines.push(`*Attachments:* ${d.attachments.map((a) => `${a.filename} (${a.size} B)`).join(', ')}`);
	const suspect = d.attachments.filter((a) => looksLikeSecretFile(a.filename)).map((a) => a.filename);
	if (suspect.length) lines.push(`:warning: *Check before sending:* ${suspect.join(', ')} — the name looks like a key, password or env file.`);
	return `${lines.join('\n')}\n\n${body || '(no plain-text body)'}`;
}

/**
 * Raises the send card and applies the owner's answer.
 */
export class GmailSendApprovalService implements DecisionKindHandler {
	private readonly logger: ComponentLogger;
	/** Holds being discarded by the owner right now (their settle note says the draft is gone) */
	private readonly discarding = new Set<string>();

	constructor(private readonly deps: GmailSendApprovalDeps) {
		this.logger = LoggerService.getInstance().createComponentLogger('GmailSendApproval');
	}

	/**
	 * A draft was held: read it, remember what the owner will be shown and ask.
	 *
	 * @param hold - The held send
	 * @returns True when a card was raised
	 */
	async onHeld(hold: HeldSend): Promise<boolean> {
		const decisions = this.deps.decisions();
		if (!decisions || !this.deps.canAskInSlack()) return false;
		const gmail = this.deps.gmailFor(hold.account);
		const draft = await gmail.getDraft(hold.draftId);
		const fingerprint = fingerprintDraft(draft);
		const agentName = (await this.deps.agentNameOf?.(hold.agentSession).catch(() => undefined)) ?? hold.agentSession;
		const decision = await decisions.askPrebuilt({
			kind: 'gmail_send',
			asker: hold.agentSession,
			question: approvalQuestion(agentName, draft),
			options: [
				{ key: GMAIL_SEND_KEYS.SEND, label: 'Yes', detail: 'send exactly this email, once' },
				{ key: GMAIL_SEND_KEYS.NOT_NOW, label: 'Not now', detail: 'nothing is sent; the draft stays in Gmail' },
			],
			defaultKey: GMAIL_SEND_KEYS.NOT_NOW,
			yesKey: GMAIL_SEND_KEYS.SEND,
			deadline: new Date(Date.now() + GMAIL_SEND_DEADLINE_MS),
			sensitive: 'email',
			gmail: { agentSession: hold.agentSession, agentName, holdId: hold.id, draftId: hold.draftId, to: hold.to, subject: hold.subject },
		});
		updateHeldSend(hold.id, { fingerprint, decisionId: decision.id });
		this.logger.info('Asked the owner about a drafted email', { holdId: hold.id, decisionId: decision.id });
		return true;
	}

	/**
	 * Detach a hold from its card before the draft changes: a Yes on the old card
	 * lands in the "replaced by a newer one" path and sends nothing.
	 *
	 * @param holdId - Hold id
	 * @returns The id of the card that was attached, if any
	 */
	detach(holdId: string): string | undefined {
		const hold = getHeldSend(holdId);
		const old = hold?.decisionId;
		if (hold) updateHeldSend(holdId, { fingerprint: undefined, decisionId: undefined });
		return old;
	}

	/**
	 * Withdraw a card that no longer matches its draft. Never throws.
	 *
	 * @param decisionId - Card to withdraw
	 * @param note - Reason shown on the card
	 */
	async withdrawCard(decisionId: string, note: string): Promise<void> {
		try {
			await this.deps.decisions()?.cancelWhere?.((d) => d.id === decisionId, note);
		} catch (err) {
			this.logger.warn('Could not withdraw an old send card', { decisionId, error: err instanceof Error ? err.message : String(err) });
		}
	}

	/**
	 * The owner answered on the dashboard route: settle the card so it and the
	 * send agree.
	 *
	 * @param holdId - Hold id
	 * @param answer - What the owner chose
	 * @returns True when a card carried the answer
	 */
	async answerFromOwner(holdId: string, answer: 'send' | 'discard'): Promise<boolean> {
		const hold = getHeldSend(holdId);
		const decisions = this.deps.decisions();
		if (!hold?.decisionId || !decisions) return false;
		await decisions.chooseFromDashboard(hold.decisionId, answer === 'send' ? GMAIL_SEND_KEYS.SEND : GMAIL_SEND_KEYS.NOT_NOW);
		return true;
	}

	/**
	 * The owner discarded the draft on the owner-only route (which deletes it).
	 * Settles the card as "not now" and tells the agent the draft is gone.
	 *
	 * @param holdId - Hold id
	 */
	async discarded(holdId: string): Promise<void> {
		this.discarding.add(holdId);
		try {
			await this.answerFromOwner(holdId, 'discard');
		} finally {
			this.discarding.delete(holdId);
		}
	}

	/**
	 * A `gmail_send` card settled. The only place a held draft is sent.
	 *
	 * @param decision - The settled decision
	 * @returns Note for the drafting agent, or null
	 */
	async onSettled(decision: OwnerDecision): Promise<string | null> {
		const subject = decision.gmail;
		if (!subject) return null;
		const hold = getHeldSend(subject.holdId);
		const sendChosen = decision.status === 'resolved' && decision.chosenKey === GMAIL_SEND_KEYS.SEND;
		if (!hold || hold.decisionId !== decision.id) {
			// Nothing to send. A Not now / expiry with no hold needs no news, but a
			// Yes must never vanish: the card shows Yes, so say it was not sent.
			if (!sendChosen || wasSettled(decision.id)) return null;
			const why = !hold ? 'the pending send was lost (the draft is no longer held)' : 'this card was replaced by a newer one for the same draft';
			const note = `Not sent: ${why}. The draft is still in Gmail.`;
			this.logger.warn('Send approved but no matching hold — not sent', { holdId: subject.holdId, decisionId: decision.id, held: !!hold });
			await this.deps.decisions()?.replyInThread?.(decision.id, note).catch(() => false);
			return `[GMAIL] The owner tapped Yes on "${subject.subject}" to ${subject.to}, but it was NOT sent: ${why}. The draft is still in Gmail; ask the owner whether to try again.`;
		}

		markSettled(decision.id);
		if (decision.status !== 'resolved' || decision.chosenKey !== GMAIL_SEND_KEYS.SEND) {
			clearHeldSend(hold.id);
			this.logger.info('Drafted email not sent', { holdId: hold.id, status: decision.status });
			recordActivity({
				actor: decisionActor(decision),
				action: 'send.gmail.declined',
				target: { type: 'gmail_draft', id: hold.draftId, name: hold.subject },
				after: { to: hold.to, status: decision.status, draftedBy: hold.agentSession, decisionId: decision.id, discarded: this.discarding.has(hold.id) },
			});
			// Never deletes the draft: only an owner tap on Discard does (via discarded()).
			if (this.discarding.has(hold.id)) return `[GMAIL] The owner discarded "${hold.subject}" to ${hold.to}; the draft was deleted. Do not send it another way.`;
			if (decision.status === 'defaulted' || decision.status === 'expired') {
				return `[GMAIL] "${hold.subject}" to ${hold.to} was not approved in 24h; nothing was sent and the draft is left in Gmail.`;
			}
			if (decision.status === 'resolved') return `[GMAIL] The owner said not now to "${hold.subject}" to ${hold.to}. Nothing was sent; the draft stays in Gmail. Do not send it another way.`;
			return `[GMAIL] The approval card for "${hold.subject}" to ${hold.to} was withdrawn. Nothing was sent; the draft is left in Gmail.`;
		}

		const gmail = this.deps.gmailFor(hold.account);
		const current = await gmail.getDraft(hold.draftId);
		if (!hold.fingerprint || fingerprintDraft(current) !== hold.fingerprint) {
			// The text changed after the owner looked at it: that approval is for
			// a different email. Ask again, with what is there now.
			clearHeldSend(hold.id);
			const reheld = holdGmailSend({
				agentSession: hold.agentSession,
				draftId: hold.draftId,
				to: hold.to,
				subject: hold.subject,
				...(hold.claim ? { claim: hold.claim } : {}),
				...(hold.account ? { account: hold.account } : {}),
			});
			await this.onHeld(reheld);
			this.logger.warn('Drafted email changed after approval — not sent, asked again', { holdId: hold.id });
			return `[GMAIL] "${hold.subject}" was edited after the owner approved it, so it was NOT sent. A new card with the edited text is waiting for the owner.`;
		}

		const sent = await gmail.sendDraft(hold.draftId);
		clearHeldSend(hold.id);
		// Activity log (crewly#881): the one line that says who released this email and when.
		recordActivity({
			actor: decisionActor(decision),
			action: 'send.gmail',
			target: { type: 'gmail_draft', id: hold.draftId, name: hold.subject },
			after: { to: hold.to, messageId: sent.id, threadId: sent.threadId, draftedBy: hold.agentSession, decisionId: decision.id, ...(hold.account ? { account: hold.account } : {}) },
		});
		// Audit line: who, what, to whom, on which owner decision.
		this.logger.info('Owner approved a drafted email — sent', {
			holdId: hold.id,
			decisionId: decision.id,
			to: hold.to,
			subject: hold.subject,
			messageId: sent.id,
			threadId: sent.threadId,
			agentSession: hold.agentSession,
		});
		try {
			await this.deps.onSent?.({ threadId: sent.threadId, agentSession: hold.agentSession, ...(hold.account ? { account: hold.account } : {}) });
		} catch (err) {
			this.logger.warn('Could not watch the thread after sending', { threadId: sent.threadId, error: err instanceof Error ? err.message : String(err) });
		}
		return `[GMAIL] The owner approved and "${hold.subject}" was sent to ${hold.to} (thread ${sent.threadId}). Replies on that thread will wake you.`;
	}
}
