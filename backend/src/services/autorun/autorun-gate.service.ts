/**
 * Holds an agent's start while its project config would run a command the
 * owner has not allowed, and asks the owner once per content.
 *
 * specs/2026-12-16-autorun-precheck.md
 *
 * @module services/autorun/autorun-gate.service
 */

import { brand, brandText } from '../../../../config/brand.js';
import { createHash } from 'crypto';
import * as path from 'path';
import { AUTORUN_CONSTANTS as C } from '../../constants.js';
import type { OwnerDecision } from '../../types/decision.types.js';
import { redactSecrets } from '../../utils/secret-redactor.js';
import { RuntimeStartupBlockedError } from '../agent/runtime-startup-blocked.error.js';
import { LoggerService, ComponentLogger } from '../core/logger.service.js';
import { PENDING_DECISION_STATUSES } from '../decisions/decision-store.js';
import type { SystemAskInput } from '../decisions/decision.service.js';
import type { AutorunApprovalStore, AutorunState } from './autorun-approval.store.js';
import { cleanLabel, scanProject, type AutorunItem, type AutorunProblem, type AutorunScan } from './autorun-scanner.js';
import { describeVerdict, judgeItems } from './autorun-known-tools.js';

/** The part of the decision service the gate uses. */
export interface AutorunDecisionApi {
	askSystem(input: SystemAskInput): Promise<OwnerDecision>;
	get(id: string): Promise<OwnerDecision | null | undefined>;
	/** Withdraw open cards; used when the list now passes what one asked about */
	cancelWhere?(filter: (d: OwnerDecision) => boolean, note?: string): Promise<number>;
}

/** Dependencies. */
export interface AutorunGateDeps {
	store: AutorunApprovalStore;
	decisions: () => AutorunDecisionApi | null;
	/** Start again the agents that were held, after the owner allowed */
	resume?: (sessionNames: string[]) => Promise<void>;
	now?: () => Date;
	scan?: (projectPath: string) => AutorunScan;
	logger?: ComponentLogger;
}

/** What still needs the owner in one scan. */
interface Held {
	items: AutorunItem[];
	declined: AutorunItem[];
	/** Unreadable files the owner has already declined */
	declinedProblems: AutorunProblem[];
}

/**
 * The key a declined unreadable file is remembered by: its name, what is wrong
 * with it, and its content.
 *
 * @param p - Problem
 * @returns Key
 */
export function problemHash(p: AutorunProblem): string {
	return createHash('sha256').update(['problem', p.file, p.reason, p.state].join('\n')).digest('hex');
}

/**
 * The key one card stands for: the same content anywhere gives the same key.
 *
 * @param scan - Scan result
 * @param items - Commands not yet allowed
 * @returns Key
 */
export function cardKey(scan: AutorunScan, items: AutorunItem[]): string {
	const parts = [...items.map((i) => i.hash), ...scan.problems.map(problemHash)].sort();
	return createHash('sha256').update(parts.join('\n')).digest('hex');
}

/**
 * A command as the card shows it: secrets masked, the middle cut when it is
 * too long, and said so.
 *
 * @param command - Command
 * @returns Text safe for a code block
 */
export function commandForCard(command: string): string {
	// Control and bidi characters could reorder or hide what is shown.
	const text = redactSecrets(command)
		.replace(/(?![\n\t])[\p{Cc}\p{Cf}\u2028\u2029]/gu, '')
		.replace(/```/g, "'''");
	const max = C.CARD_COMMAND_MAX_CHARS;
	if (text.length <= max) return text;
	const half = Math.floor(max / 2);
	return `${text.slice(0, half)}\n… ${text.length - 2 * half} characters not shown; read the file before allowing …\n${text.slice(-half)}`;
}

/**
 * One card section per command and per unreadable file.
 *
 * @param scan - Scan result
 * @param items - Commands shown
 * @param hidden - Commands left for the next card
 * @returns mrkdwn sections
 */
export function cardBody(scan: AutorunScan, items: AutorunItem[], hidden: number): string[] {
	const body = items.map((i) => {
		const scripts = i.scripts.map((s) => `${cleanLabel(s.ref)}${s.state === 'missing' ? ' (not found)' : ''}`).join(', ');
		// No local script resolved (`npx x`, a binary on PATH, a URL): say that
		// allowing it allows this text only.
		let note = '';
		if (!i.scripts.some((ref) => ref.state !== 'missing')) {
			note = '\n_Only this text was checked. The program it starts was not._';
		} else if (i.unchecked) {
			note = '\n_Not every program this command starts was checked. Allowing it approves this text and the scripts listed under Runs (looked up without following `cd`)._';
		}
		const context = i.context ? `\nLaunched with:\n\`\`\`\n${commandForCard(i.context)}\n\`\`\`` : '';
		return `*${cleanLabel(i.kind)}* in \`${cleanLabel(i.file)}\`${scripts ? `\nRuns: ${scripts}` : ''}\n\`\`\`\n${commandForCard(i.command)}\n\`\`\`${context}${note}`;
	});
	for (const p of scan.problems) body.push(`*Could not check* \`${cleanLabel(p.file)}\`: ${cleanLabel(p.reason)}`);
	if (hidden > 0) body.push(`${hidden} more command(s) will be asked on the next card.`);
	if (scan.reportOnly.length) body.push(`Also present, not covered by this check: ${scan.reportOnly.map((f) => `\`${cleanLabel(f)}\``).join(', ')}`);
	body.push('Until you answer, every agent that opens this project on this machine stays stopped and messages to it wait.');
	body.push('The check covers configured commands and the local scripts they name, not files those scripts load, programs installed elsewhere or downloaded at run time, nor instructions written in CLAUDE.md or similar.');
	return body;
}

/** What a held agent waits on. */
export interface AutorunWaitingCard {
	/** `D-<n>`; null while the card is not posted yet */
	decisionId: string | null;
	/** Project folder name */
	project: string | null;
	/** Commands on the card */
	commands: number;
	/** Unreadable files on the card */
	unreadable: number;
	/** Agents waiting on the card */
	agents: number;
}

/**
 * The two variable parts of the notes shown while an agent is held.
 *
 * @param card - What the agent waits on
 * @returns `card` (` (card D-12)` or empty) and `what` (one sentence)
 */
export function describeWaitingCard(card: AutorunWaitingCard): { card: string; what: string } {
	const parts: string[] = [];
	if (card.commands) parts.push(`${card.commands} new or changed auto-run command(s)`);
	if (card.unreadable) parts.push(brand`${card.unreadable} config file(s) Crewly cannot read`);
	const where = card.project ? ` in ${card.project}` : '';
	const others = card.agents > 1 ? ` ${card.agents} agents are stopped on it.` : '';
	return {
		card: card.decisionId ? ` (card ${card.decisionId})` : '',
		what: `It is about ${parts.join(' and ') || 'auto-run commands'}${where}.${others}`,
	};
}

/** Whether a running agent's conversation may be cleared. */
export type AutorunClearState = 'clear' | 'waiting' | 'declined';

/** The gate. */
export class AutorunGateService {
	private readonly logger: ComponentLogger;
	private readonly now: () => Date;
	/** Serialises asks, so agents starting together share one card */
	private queue: Promise<unknown> = Promise.resolve();
	/** Retry of a card that could not be posted */
	private retryTimer: NodeJS.Timeout | null = null;
	private retries = 0;

	/** @param deps - Dependencies */
	constructor(private readonly deps: AutorunGateDeps) {
		this.logger = deps.logger ?? LoggerService.getInstance().createComponentLogger('AutorunGate');
		this.now = deps.now ?? (() => new Date());
	}

	/**
	 * Call right before anything that would run or trust the project's config.
	 *
	 * @param sessionName - Agent being started
	 * @param projectPath - Directory it starts in
	 * @throws RuntimeStartupBlockedError `autorun_approval_required` while something is not allowed
	 */
	async assertApproved(sessionName: string, projectPath: string): Promise<void> {
		const scan = this.scan(sessionName, projectPath);
		const held = this.held(scan);
		if (!held.items.length && !scan.problems.length) return;
		const where = cleanLabel(projectPath);
		if (held.declined.length) {
			throw this.blocked(
				`Not started: you did not allow ${held.declined.length} auto-run command(s) in ${where} (${cleanLabel(held.declined[0].kind)} in ${cleanLabel(held.declined[0].file)}). Change or remove them to start this agent.`,
			);
		}
		if (!held.items.length && held.declinedProblems.length === scan.problems.length) {
			throw this.blocked(
				`Not started: ${cleanLabel(scan.problems[0].file)} in ${where} cannot be read and you chose not to start. Fix or remove it to start this agent.`,
			);
		}
		const asked = await this.ask(sessionName, projectPath, scan, held.items);
		const files = [...new Set([...held.items.map((i) => i.file), ...scan.problems.map((p) => p.file)])].map(cleanLabel).join(', ');
		throw this.blocked(
			`Waiting for your approval: ${held.items.length} new or changed auto-run command(s), ${scan.problems.length} unreadable file(s) in ${files}.` +
				(asked ? ` Card ${asked}.` : brandText(' The card could not be posted yet; Crewly will post it.')),
		);
	}

	/**
	 * Whether a running agent's conversation may be cleared (`/clear` starts
	 * servers added to the config since launch). Asks on the same card as a
	 * start, but does not add the agent to the ones restarted on approval: it is
	 * running, and the caller clears it later.
	 *
	 * @param projectPath - The agent's directory
	 * @returns `clear`, `waiting` (card open or not posted yet) or `declined`
	 */
	async checkClear(projectPath: string): Promise<AutorunClearState> {
		const scan = this.scan('(running agent)', projectPath);
		const held = this.held(scan);
		if (!held.items.length && !scan.problems.length) return 'clear';
		if (held.declined.length || (!held.items.length && held.declinedProblems.length === scan.problems.length)) return 'declined';
		await this.ask(null, projectPath, scan, held.items);
		return 'waiting';
	}

	/**
	 * Whether an agent is held until the owner answers a card.
	 *
	 * @param sessionName - Agent session
	 * @returns True while a card (posted or not) lists it
	 */
	isWaiting(sessionName: string): boolean {
		return Object.values(this.deps.store.read().pending).some((p) => p.sessions.includes(sessionName));
	}

	/**
	 * What an agent held by a card waits on, for the notes shown to the owner.
	 *
	 * @param sessionName - Agent session
	 * @returns The card (id null while it is not posted), project name, how many commands and how many agents wait; null when not held
	 */
	waitingCard(sessionName: string): AutorunWaitingCard | null {
		const pending = Object.values(this.deps.store.read().pending).find((p) => p.sessions.includes(sessionName));
		if (!pending) return null;
		return {
			decisionId: pending.decisionId || null,
			project: pending.projectPath ? cleanLabel(path.basename(pending.projectPath)) : null,
			commands: pending.items.length,
			unreadable: pending.problems?.length ?? 0,
			agents: pending.sessions.length,
		};
	}

	/**
	 * Post the cards for agents that were held while no card could be posted
	 * (before the server was wired, or when posting failed), and start the ones
	 * that no longer need one.
	 */
	async postWaiting(): Promise<void> {
		const decisions = this.deps.decisions();
		if (!decisions) return;
		const state = this.deps.store.read();
		// Not posted yet, or asking about something the built-in list now passes.
		const waiting = Object.entries(state.pending).filter(
			([, p]) => p.projectPath && (!p.decisionId || this.asksAboutListed(p.projectPath, p.items, state)),
		);
		if (!waiting.length) return;
		this.deps.store.update((s) => {
			for (const [key] of waiting) delete s.pending[key];
		});
		// Before asking again, so an agent is never left with two open cards.
		const stale = new Set(waiting.filter(([, p]) => p.decisionId).map(([key]) => key));
		if (stale.size && decisions.cancelWhere) {
			await decisions
				.cancelWhere(
					(d) => d.kind === 'autorun_command' && Boolean(d.system && stale.has(d.system.key)),
					brandText('Withdrawn: Crewly now starts the listed public tools without asking.'),
				)
				.catch((err) => this.logger.warn('Could not withdraw old auto-run cards', { error: String(err) }));
		}
		const resume: string[] = [];
		for (const [, p] of waiting) {
			for (const session of p.sessions) {
				try {
					await this.assertApproved(session, p.projectPath as string);
					resume.push(session);
				} catch (err) {
					// Still held: assertApproved has asked or recorded it again.
					this.logger.info('Held agent is still waiting', { sessionName: session, error: err instanceof Error ? err.message : String(err) });
				}
			}
		}
		await this.restart(resume);
	}

	/** Whether an open card asks about something that now passes by the list */
	private asksAboutListed(projectPath: string, asked: { hash: string }[], state: AutorunState): boolean {
		try {
			const { items } = this.scan('(open card)', projectPath);
			const held = new Set(judgeItems(items, state).held.map((i) => i.hash));
			return asked.some((a) => !held.has(a.hash) && items.some((i) => i.hash === a.hash && i.listed));
		} catch (err) {
			this.logger.warn('Could not re-check an open auto-run card', { error: String(err) });
			return false;
		}
	}

	/**
	 * Whether a project may be trusted now. Never asks.
	 *
	 * @param projectPath - Project directory
	 * @returns True when nothing in it waits for the owner
	 */
	isClear(projectPath: string): boolean {
		const scan = this.scan('(project setup)', projectPath);
		return !scan.problems.length && !this.held(scan).items.length;
	}

	/**
	 * The `autorun_command` decision-kind handler.
	 *
	 * @param d - Settled decision
	 * @returns null (no agent asked, so none gets a note)
	 */
	async onSettled(d: OwnerDecision): Promise<null> {
		if (d.kind !== 'autorun_command' || !d.system) return null;
		const key = d.system.key;
		const pending = this.deps.store.read().pending[key];
		if (!pending || pending.decisionId !== d.id) {
			this.logger.info('Ignoring an old auto-run decision', { decisionId: d.id });
			return null;
		}
		const label = d.status === 'resolved' ? d.options.find((o) => o.key === d.chosenKey)?.label : undefined;
		const at = this.now().toISOString();
		const answers = pending.items.map((i) => [i.hash, { kind: i.kind, command: redactSecrets(i.command), decisionId: d.id, at }] as const);
		const unreadable = (pending.problems ?? []).map((hash) => [hash, { kind: 'unreadable config', command: '', decisionId: d.id, at }] as const);
		const resume = new Set<string>();
		this.deps.store.update((state) => {
			delete state.pending[key];
			if (label === C.OPTIONS.APPROVE || label === C.OPTIONS.RECHECK) {
				pending.sessions.forEach((s) => resume.add(s));
				if (label === C.OPTIONS.RECHECK) return;
				for (const [hash, answer] of answers) {
					state.approved[hash] = answer;
					delete state.declined[hash];
				}
				// Other open cards whose commands are now all allowed are moot.
				for (const [other, p] of Object.entries(state.pending)) {
					if (!p.items.length || !p.items.every((i) => state.approved[i.hash])) continue;
					p.sessions.forEach((s) => resume.add(s));
					delete state.pending[other];
				}
				return;
			}
			// An answer by the owner is remembered; a deadline or a withdrawal is not one.
			if (d.status === 'skipped' || (d.status === 'resolved' && label === C.OPTIONS.DECLINE)) {
				for (const [hash, answer] of [...answers, ...unreadable]) state.declined[hash] = answer;
			}
		});
		this.logger.info('Auto-run decision settled', { decisionId: d.id, status: d.status, resumed: resume.size });
		await this.restart([...resume]);
		return null;
	}

	/** Start held agents again. */
	private async restart(sessions: string[]): Promise<void> {
		if (!sessions.length || !this.deps.resume) return;
		await this.deps.resume(sessions).catch((err) =>
			this.logger.warn('Could not restart held agents', { sessions, error: err instanceof Error ? err.message : String(err) }),
		);
	}

	/** Scan and say what was examined. */
	private scan(sessionName: string, projectPath: string): AutorunScan {
		const scan = (this.deps.scan ?? scanProject)(path.resolve(projectPath));
		this.logger.info(`Auto-run check: ${scan.filesExamined.length} config file(s) examined`, {
			sessionName,
			projectPath,
			files: scan.filesExamined,
			commands: scan.items.length,
			problems: scan.problems.length,
			reportOnly: scan.reportOnly,
		});
		return scan;
	}

	/** The commands the owner has not allowed. */
	private held(scan: AutorunScan): Held {
		const state = this.deps.store.read();
		const verdict = judgeItems(scan.items, state);
		const items = verdict.held;
		this.logger.info(describeVerdict(verdict), { passed: verdict.passed, notListed: scan.notListed });
		return {
			items,
			declined: items.filter((i) => state.declined[i.hash]),
			declinedProblems: scan.problems.filter((p) => state.declined[problemHash(p)]),
		};
	}

	/** Join the open card for this content, or post one. Returns its id. */
	private ask(sessionName: string | null, projectPath: string, scan: AutorunScan, items: AutorunItem[]): Promise<string | null> {
		const next = this.queue.then(() => this.askOnce(sessionName, projectPath, scan, items));
		this.queue = next.catch(() => undefined);
		return next.catch((err) => {
			this.logger.warn('Could not ask the owner about auto-run commands', { error: err instanceof Error ? err.message : String(err) });
			this.remember(cardKey(scan, items), '', sessionName, projectPath, scan, items);
			this.scheduleRetry();
			return null;
		});
	}

	/** Record who waits on a card; an empty id means it is not posted yet. */
	private remember(key: string, decisionId: string, sessionName: string | null, projectPath: string, scan: AutorunScan, items: AutorunItem[]): void {
		this.deps.store.update((s) => {
			s.pending[key] = {
				decisionId,
				projectPath: path.resolve(projectPath),
				items: items.slice(0, C.CARD_MAX_ITEMS).map((i) => ({ hash: i.hash, kind: i.kind, command: redactSecrets(i.command) })),
				problems: scan.problems.map(problemHash),
				sessions: [...new Set([...(s.pending[key]?.sessions ?? []), ...(sessionName ? [sessionName] : [])])],
			};
		});
	}

	/** Try the unposted cards again later, a bounded number of times. */
	private scheduleRetry(): void {
		if (this.retryTimer || this.retries >= C.POST_RETRY_MAX) return;
		const delay = C.POST_RETRY_MS * 2 ** this.retries;
		this.retries += 1;
		this.retryTimer = setTimeout(() => {
			this.retryTimer = null;
			void this.postWaiting().catch((err) => this.logger.warn('Could not post waiting auto-run cards', { error: String(err) }));
		}, delay);
		this.retryTimer.unref?.();
	}

	private async askOnce(sessionName: string | null, projectPath: string, scan: AutorunScan, items: AutorunItem[]): Promise<string | null> {
		const decisions = this.deps.decisions();
		const key = cardKey(scan, items);
		if (!decisions) {
			this.remember(key, '', sessionName, projectPath, scan, items);
			return null;
		}
		const pending = this.deps.store.read().pending[key];
		if (pending?.decisionId) {
			const open = await decisions.get(pending.decisionId);
			if (open && PENDING_DECISION_STATUSES.has(open.status)) {
				if (sessionName && !pending.sessions.includes(sessionName)) {
					this.deps.store.update((s) => s.pending[key]?.sessions.push(sessionName));
				}
				return pending.decisionId;
			}
		}
		const shown = items.slice(0, C.CARD_MAX_ITEMS);
		const approvable = shown.length > 0;
		const decision = await decisions.askSystem({
			kind: 'autorun_command',
			system: { key, defaultIsDecline: true },
			title: 'Auto-run command needs your approval',
			question: approvable
				? `Allow ${shown.length} command(s) that run on their own when an agent opens ${cleanLabel(path.basename(projectPath))}?`
				: brand`${cleanLabel(path.basename(projectPath))} has config Crewly cannot read, so its agent is not started. Fix it, then check again.`,
			body: cardBody(scan, shown, items.length - shown.length),
			options: [approvable ? C.OPTIONS.APPROVE : C.OPTIONS.RECHECK, C.OPTIONS.DECLINE],
			default: C.OPTIONS.DECLINE,
			deadline: new Date(this.now().getTime() + C.DEADLINE_MS),
			sensitive: 'autorun_command',
		});
		this.retries = 0;
		this.remember(key, decision.id, sessionName, projectPath, scan, shown);
		return decision.id;
	}

	private blocked(message: string): RuntimeStartupBlockedError {
		return new RuntimeStartupBlockedError('autorun_approval_required', message);
	}
}
