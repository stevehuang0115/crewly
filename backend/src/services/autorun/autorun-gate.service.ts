/**
 * Holds an agent's start while its project config would run a command the
 * owner has not allowed, and asks the owner once per content.
 *
 * specs/2026-12-16-autorun-precheck.md
 *
 * @module services/autorun/autorun-gate.service
 */

import { createHash } from 'crypto';
import * as path from 'path';
import { AUTORUN_CONSTANTS as C } from '../../constants.js';
import type { OwnerDecision } from '../../types/decision.types.js';
import { redactSecrets } from '../../utils/secret-redactor.js';
import { RuntimeStartupBlockedError } from '../agent/runtime-startup-blocked.error.js';
import { LoggerService, ComponentLogger } from '../core/logger.service.js';
import { PENDING_DECISION_STATUSES } from '../decisions/decision-store.js';
import type { SystemAskInput } from '../decisions/decision.service.js';
import type { AutorunApprovalStore } from './autorun-approval.store.js';
import { scanProject, type AutorunItem, type AutorunScan } from './autorun-scanner.js';

/** The part of the decision service the gate uses. */
export interface AutorunDecisionApi {
	askSystem(input: SystemAskInput): Promise<OwnerDecision>;
	get(id: string): Promise<OwnerDecision | null | undefined>;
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
}

/**
 * The key one card stands for: the same content anywhere gives the same key.
 *
 * @param scan - Scan result
 * @param items - Commands not yet allowed
 * @returns Key
 */
export function cardKey(scan: AutorunScan, items: AutorunItem[]): string {
	const parts = [...items.map((i) => i.hash), ...scan.problems.map((p) => `${p.file}:${p.reason}`)].sort();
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
	const text = redactSecrets(command).replace(/```/g, "'''");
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
		const scripts = i.scripts.map((s) => `${s.ref}${s.state === 'missing' ? ' (not found)' : ''}`).join(', ');
		// No local script resolved (`npx x`, a binary on PATH, a URL): say that
		// allowing it allows this text only.
		const textOnly = !i.scripts.some((ref) => ref.state !== 'missing');
		const note = textOnly ? '\n_Only this text was checked. The program it starts was not._' : '';
		return `*${i.kind}* in \`${i.file}\`${scripts ? `\nRuns: ${scripts}` : ''}\n\`\`\`\n${commandForCard(i.command)}\n\`\`\`${note}`;
	});
	for (const p of scan.problems) body.push(`*Could not check* \`${p.file}\`: ${p.reason}`);
	if (hidden > 0) body.push(`${hidden} more command(s) will be asked on the next card.`);
	if (scan.reportOnly.length) body.push(`Also present, not covered by this check: ${scan.reportOnly.map((f) => `\`${f}\``).join(', ')}`);
	body.push('The check covers configured commands and the local scripts they name, not files those scripts load, programs installed elsewhere or downloaded at run time, nor instructions written in CLAUDE.md or similar.');
	return body;
}

/** The gate. */
export class AutorunGateService {
	private readonly logger: ComponentLogger;
	private readonly now: () => Date;
	/** Serialises asks, so agents starting together share one card */
	private queue: Promise<unknown> = Promise.resolve();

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
		if (held.declined.length) {
			throw this.blocked(
				`Not started: you did not allow ${held.declined.length} auto-run command(s) in ${projectPath} (${held.declined[0].kind} in ${held.declined[0].file}). Change or remove them to start this agent.`,
			);
		}
		const asked = await this.ask(sessionName, projectPath, scan, held.items);
		const files = [...new Set([...held.items.map((i) => i.file), ...scan.problems.map((p) => p.file)])].join(', ');
		throw this.blocked(
			`Waiting for your approval: ${held.items.length} new or changed auto-run command(s), ${scan.problems.length} unreadable file(s) in ${files}.` +
				(asked ? ` Card ${asked}.` : ' The card could not be posted; start the agent again to retry.'),
		);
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
				for (const [hash, answer] of answers) state.declined[hash] = answer;
			}
		});
		this.logger.info('Auto-run decision settled', { decisionId: d.id, status: d.status, resumed: resume.size });
		if (resume.size && this.deps.resume) {
			await this.deps.resume([...resume]).catch((err) =>
				this.logger.warn('Could not restart held agents', { sessions: [...resume], error: err instanceof Error ? err.message : String(err) }),
			);
		}
		return null;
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
		const unique = new Map(scan.items.filter((i) => !state.approved[i.hash]).map((i) => [i.hash, i]));
		const items = [...unique.values()];
		return { items, declined: items.filter((i) => state.declined[i.hash]) };
	}

	/** Join the open card for this content, or post one. Returns its id. */
	private ask(sessionName: string, projectPath: string, scan: AutorunScan, items: AutorunItem[]): Promise<string | null> {
		const next = this.queue.then(() => this.askOnce(sessionName, projectPath, scan, items));
		this.queue = next.catch(() => undefined);
		return next.catch((err) => {
			this.logger.warn('Could not ask the owner about auto-run commands', { error: err instanceof Error ? err.message : String(err) });
			return null;
		});
	}

	private async askOnce(sessionName: string, projectPath: string, scan: AutorunScan, items: AutorunItem[]): Promise<string | null> {
		const decisions = this.deps.decisions();
		if (!decisions) return null;
		const key = cardKey(scan, items);
		const pending = this.deps.store.read().pending[key];
		if (pending) {
			const open = await decisions.get(pending.decisionId);
			if (open && PENDING_DECISION_STATUSES.has(open.status)) {
				if (!pending.sessions.includes(sessionName)) {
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
				? `Allow ${shown.length} command(s) that run on their own when an agent opens ${path.basename(projectPath)}?`
				: `${path.basename(projectPath)} has config Crewly cannot read, so its agent is not started. Fix it, then check again.`,
			body: cardBody(scan, shown, items.length - shown.length),
			options: [approvable ? C.OPTIONS.APPROVE : C.OPTIONS.RECHECK, C.OPTIONS.DECLINE],
			default: C.OPTIONS.DECLINE,
			deadline: new Date(this.now().getTime() + C.DEADLINE_MS),
			sensitive: 'autorun_command',
		});
		this.deps.store.update((s) => {
			s.pending[key] = {
				decisionId: decision.id,
				items: shown.map((i) => ({ hash: i.hash, kind: i.kind, command: redactSecrets(i.command) })),
				sessions: [...new Set([...(s.pending[key]?.sessions ?? []), sessionName])],
			};
		});
		return decision.id;
	}

	private blocked(message: string): RuntimeStartupBlockedError {
		return new RuntimeStartupBlockedError('autorun_approval_required', message);
	}
}
