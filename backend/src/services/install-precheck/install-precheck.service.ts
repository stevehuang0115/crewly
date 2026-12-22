/**
 * Third-party content is checked before it is installed, and the owner
 * answers on a card that shows the check.
 *
 * An installer downloads the content to a holding folder (nothing is run),
 * and hands it here with its checksum. The check reads it, a card goes to the
 * owner, and the install stops there. When the owner allows it, the installer
 * finishes from that same folder: what is installed is what was checked. An
 * answer stands for one checksum, so changed content is asked about again and
 * content the owner declined is not asked about twice.
 *
 * @module services/install-precheck/install-precheck.service
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { MESSAGE_SOURCES } from '../../constants.js';
import type { OwnerDecision } from '../../types/decision.types.js';
import type { EnqueueMessageInput } from '../../types/messaging.types.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { PENDING_DECISION_STATUSES } from '../decisions/decision-store.js';
import type { SystemAskInput } from '../decisions/decision.service.js';
import { cardBody, inspectSkillDir, judge, VERDICT_LABEL, type PrecheckInspection, type PrecheckPublisher, type PrecheckResult, type PrecheckVerdict } from './precheck.rules.js';
import type { PrecheckPending, PrecheckStore } from './precheck.store.js';

/** Card options. */
export const PRECHECK_OPTIONS = {
	INSTALL: 'Install',
	DECLINE: "Don't install",
	/** On a blocked card: the owner will decide on the machine */
	LATER: 'Keep it held',
} as const;

/** How long a card waits before the default (not installed) applies. */
export const PRECHECK_DEADLINE_MS = 7 * 24 * 60 * 60 * 1000;
/** Folder under the Crewly home that holds content while it waits. */
export const PRECHECK_HOLD_DIR = 'install-hold';
/** Conversation id of the messages agents get about an answer. */
const NOTE_CONVERSATION_ID = 'system';

/** The part of the decision service used here. */
export interface PrecheckDecisionApi {
	askSystem(input: SystemAskInput): Promise<OwnerDecision>;
	get(id: string): Promise<OwnerDecision | null | undefined>;
}

/** Finishes an install the owner allowed, from the holding folder. */
export type PrecheckFinisher = (pending: PrecheckPending, checksum: string) => Promise<{
	message: string;
	/** The installer tells the agents itself when it is done (a setup that runs for minutes) */
	quiet?: boolean;
}>;

/** Dependencies. */
export interface InstallPrecheckDeps {
	store: PrecheckStore;
	decisions: () => PrecheckDecisionApi | null;
	/** Enqueue a message for an agent (null = cannot notify) */
	enqueue?: () => ((input: EnqueueMessageInput) => void) | null;
	inspect?: (dir: string) => Promise<PrecheckInspection>;
	now?: () => number;
	logger?: ComponentLogger;
}

/** Content handed over by an installer. */
export interface PrecheckSubmission {
	/** Installer kind; its finisher is called when the owner allows it */
	kind: string;
	/** Checksum of the content (the key every answer is stored under) */
	checksum: string;
	/** Skill id */
	id: string;
	name: string;
	description: string;
	/** Where it comes from, for the card */
	source: string;
	publisher: PrecheckPublisher;
	/** Holding folder with the content */
	dir: string;
	/** Entries the download left out */
	leftOut?: readonly string[];
	/** What the finisher needs */
	install: Record<string, unknown>;
	/** Agent to tell when the owner answers */
	requesterSession?: string;
	/** The caller holds the owner's credential */
	owner?: boolean;
	/** Checksum the owner confirmed after reading the check (owner callers only) */
	confirm?: string;
	/** The name typed to confirm blocked content (owner callers only) */
	confirmName?: string;
}

/** What the installer should do next. */
export type PrecheckOutcome =
	| { state: 'allowed'; result: PrecheckResult; by: string }
	| { state: 'declined'; result: PrecheckResult; at: string }
	| { state: 'waiting'; result: PrecheckResult; decisionId: string | null; inspection: PrecheckInspection };

/** Checks third-party content and asks the owner. */
export class InstallPrecheckService {
	private readonly logger: ComponentLogger;
	private readonly now: () => number;
	private readonly inspect: (dir: string) => Promise<PrecheckInspection>;
	private readonly finishers = new Map<string, PrecheckFinisher>();

	/** @param deps - Dependencies */
	constructor(private readonly deps: InstallPrecheckDeps) {
		this.logger = deps.logger ?? LoggerService.getInstance().createComponentLogger('InstallPrecheck');
		this.now = deps.now ?? Date.now;
		this.inspect = deps.inspect ?? inspectSkillDir;
	}

	/**
	 * Register how installs of one kind are finished.
	 *
	 * @param kind - Installer kind
	 * @param finisher - Finisher
	 */
	registerFinisher(kind: string, finisher: PrecheckFinisher): void {
		this.finishers.set(kind, finisher);
	}

	/**
	 * Check content and say whether it may be installed now.
	 *
	 * @param sub - The content
	 * @returns `allowed` (the owner already answered yes for this checksum, or confirms now),
	 *   `declined`, or `waiting` (a card is with the owner)
	 * @throws When the holding folder cannot be read
	 */
	async submit(sub: PrecheckSubmission): Promise<PrecheckOutcome> {
		const inspection = await this.inspect(sub.dir);
		const result = judge({ name: sub.name, description: sub.description, publisher: sub.publisher, inspection, leftOut: sub.leftOut, now: this.now() });
		const state = this.deps.store.read();
		const approved = state.approved[sub.checksum];
		if (approved) return { state: 'allowed', result, by: approved.decisionId };

		if (sub.owner && sub.confirm === sub.checksum) {
			// Blocked content needs its name typed: a confirm that was copied along with the checksum is not enough.
			if (result.verdict !== 'block' || sub.confirmName?.trim() === sub.name) {
				this.remember('approved', sub.checksum, { id: sub.id, name: sub.name, source: sub.source, verdict: result.verdict, decisionId: 'owner' });
				return { state: 'allowed', result, by: 'owner' };
			}
		}
		const declined = state.declined[sub.checksum];
		if (declined && !sub.owner) return { state: 'declined', result, at: declined.at };
		// The owner reads the check where they asked; an agent's request goes to a card.
		if (sub.owner) return { state: 'waiting', result, decisionId: null, inspection };
		const decisionId = await this.ask(sub, result, inspection);
		return { state: 'waiting', result, decisionId, inspection };
	}

	/**
	 * Whether content waits for the owner (its holding folder is in use).
	 *
	 * @param checksum - Content checksum
	 * @returns True while a card or a hold stands for it
	 */
	isWaiting(checksum: string): boolean {
		return Boolean(this.deps.store.read().pending[checksum]);
	}

	/**
	 * The owner installs blocked (or any waiting) content from the machine.
	 *
	 * @param key - Checksum, or its first characters
	 * @param name - The skill name, typed
	 * @returns What the finisher reported
	 * @throws When nothing waits under that key, the name does not match, or the install fails
	 */
	async override(key: string, name: string): Promise<{ id: string; message: string }> {
		const pendings = Object.entries(this.deps.store.read().pending).filter(([k]) => key.length >= 8 && k.startsWith(key));
		if (pendings.length !== 1) throw new Error(pendings.length ? 'More than one waiting install starts with that id; give more of it.' : 'Nothing waits under that id.');
		const [checksum, pending] = pendings[0];
		if (name.trim() !== pending.name) throw new Error(`The name does not match. Type the skill's name exactly: ${pending.name}`);
		const done = await this.finish(checksum, pending, 'owner');
		return { id: pending.id, message: done.message };
	}

	/**
	 * The `skill_install` decision-kind handler.
	 *
	 * @param d - Settled decision
	 * @returns null (the requesting agents are told directly)
	 */
	async onSettled(d: OwnerDecision): Promise<null> {
		if (d.kind !== 'skill_install' || !d.system) return null;
		const checksum = d.system.key;
		const pending = this.deps.store.read().pending[checksum];
		if (!pending || pending.decisionId !== d.id) {
			this.logger.info('Ignoring an old install decision', { decisionId: d.id });
			return null;
		}
		const label = d.status === 'resolved' ? d.options.find((o) => o.key === d.chosenKey)?.label : undefined;
		if (label === PRECHECK_OPTIONS.INSTALL && pending.verdict !== 'block') {
			try {
				const { message, quiet } = await this.finish(checksum, pending, d.id);
				if (!quiet) this.tell(pending.sessions, `[SKILL INSTALLED] The owner allowed ${pending.name} (${pending.id}). ${message}\nNext: carry on with the task you paused.`);
			} catch (err) {
				const error = err instanceof Error ? err.message : String(err);
				this.logger.error('Install after the owner allowed it failed', { id: pending.id, error });
				this.tell(pending.sessions, `[SKILL INSTALL FAILED] The owner allowed ${pending.name} (${pending.id}), but the install failed: ${error}\nNext: tell the user plainly; do not retry until something has changed.`);
			}
			return null;
		}
		if (label === PRECHECK_OPTIONS.LATER) {
			// Stays held for the owner to install from the machine; no further card.
			this.deps.store.update((s) => {
				if (s.pending[checksum]) s.pending[checksum].decisionId = '';
			});
			this.tell(pending.sessions, `[SKILL NOT INSTALLED] ${pending.name} (${pending.id}) is blocked by the install check and the owner is keeping it held. Next: tell the user it is not available and carry on without it.`);
			return null;
		}
		// An answer by the owner is remembered; a deadline, a parked or a withdrawn card is not one.
		const answered = d.status === 'skipped' || (d.status === 'resolved' && label === PRECHECK_OPTIONS.DECLINE);
		this.deps.store.update((s) => {
			delete s.pending[checksum];
			if (answered) s.declined[checksum] = { id: pending.id, name: pending.name, source: pending.source, verdict: pending.verdict, decisionId: d.id, at: new Date(this.now()).toISOString() };
		});
		await fs.rm(pending.dir, { recursive: true, force: true }).catch(() => undefined);
		this.tell(
			pending.sessions,
			answered
				? `[SKILL NOT INSTALLED] The owner declined ${pending.name} (${pending.id}). Next: do not ask again for this version; tell the user and carry on without it.`
				: `[SKILL NOT INSTALLED] The owner did not answer the install check of ${pending.name} (${pending.id}), so it was not installed. Next: carry on without it; ask again only if the user asks for it.`,
		);
		this.logger.info('Install decision settled', { decisionId: d.id, id: pending.id, status: d.status, answered });
		return null;
	}

	/**
	 * Drop holding folders nothing waits on (a crash between download and card).
	 *
	 * @param holdRoot - The holding root
	 * @returns How many were removed
	 */
	async sweep(holdRoot: string): Promise<number> {
		const kept = new Set(Object.values(this.deps.store.read().pending).map((p) => path.resolve(p.dir)));
		const entries = await fs.readdir(holdRoot, { withFileTypes: true }).catch(() => []);
		let removed = 0;
		for (const e of entries) {
			const full = path.resolve(holdRoot, e.name);
			if (!e.isDirectory() || kept.has(full)) continue;
			await fs.rm(full, { recursive: true, force: true }).catch(() => undefined);
			removed += 1;
		}
		return removed;
	}

	/** Install from the holding folder and record the answer. */
	private async finish(checksum: string, pending: PrecheckPending, by: string): Promise<{ message: string; quiet: boolean }> {
		const finisher = this.finishers.get(pending.kind);
		if (!finisher) throw new Error(`no installer for "${pending.kind}"`);
		const { message, quiet } = await finisher(pending, checksum);
		this.deps.store.update((s) => {
			delete s.pending[checksum];
			delete s.declined[checksum];
		});
		this.remember('approved', checksum, { id: pending.id, name: pending.name, source: pending.source, verdict: pending.verdict, decisionId: by });
		this.logger.info('Checked content installed', { id: pending.id, checksum: checksum.slice(0, 12), verdict: pending.verdict, by });
		return { message, quiet: quiet === true };
	}

	/** Record an answer. */
	private remember(list: 'approved' | 'declined', checksum: string, answer: { id: string; name: string; source: string; verdict: PrecheckVerdict; decisionId: string }): void {
		this.deps.store.update((s) => {
			s[list][checksum] = { ...answer, at: new Date(this.now()).toISOString() };
		});
	}

	/** Post the card once per content; a second asker joins the first card. */
	private async ask(sub: PrecheckSubmission, result: PrecheckResult, inspection: PrecheckInspection): Promise<string | null> {
		const decisions = this.deps.decisions();
		const existing = this.deps.store.read().pending[sub.checksum];
		const join = (decisionId: string): void =>
			this.deps.store.update((s) => {
				const p = s.pending[sub.checksum];
				const sessions = [...new Set([...(p?.sessions ?? []), ...(sub.requesterSession ? [sub.requesterSession] : [])])];
				s.pending[sub.checksum] = {
					kind: sub.kind,
					id: sub.id,
					name: sub.name,
					source: sub.source,
					verdict: result.verdict,
					reasons: result.reasons.slice(0, 8),
					decisionId,
					dir: sub.dir,
					// The first request's details stand (what it paused, for the message when it is ready).
					install: p?.install ?? sub.install,
					sessions,
					createdAt: p?.createdAt ?? new Date(this.now()).toISOString(),
				};
			});
		if (existing?.decisionId && decisions) {
			const open = await decisions.get(existing.decisionId);
			if (open && PENDING_DECISION_STATUSES.has(open.status)) {
				join(existing.decisionId);
				return existing.decisionId;
			}
		}
		// Held on the machine by the owner ("Keep it held"): no second card.
		if (existing && !existing.decisionId && existing.verdict === 'block') {
			join('');
			return null;
		}
		if (!decisions) {
			join('');
			return null;
		}
		const blocked = result.verdict === 'block';
		const decision = await decisions.askSystem({
			kind: 'skill_install',
			system: { key: sub.checksum, defaultIsDecline: true },
			title: `Install check: ${VERDICT_LABEL[result.verdict]}`,
			question: blocked
				? `${sub.name} is blocked by the install check and was not installed. To install it anyway, run on the machine: crewly skills allow ${sub.checksum.slice(0, 12)} --name "${sub.name}"`
				: `Install the skill ${sub.name} from ${sub.source}?`,
			body: cardBody({ name: sub.name, description: sub.description, publisher: sub.publisher, inspection, leftOut: sub.leftOut, now: this.now(), source: sub.source, result }),
			options: blocked ? [PRECHECK_OPTIONS.DECLINE, PRECHECK_OPTIONS.LATER] : [PRECHECK_OPTIONS.INSTALL, PRECHECK_OPTIONS.DECLINE],
			default: PRECHECK_OPTIONS.DECLINE,
			deadline: new Date(this.now() + PRECHECK_DEADLINE_MS),
		});
		join(decision.id);
		return decision.id;
	}

	/** Tell the agents that asked. */
	private tell(sessions: readonly string[], content: string): void {
		const enqueue = this.deps.enqueue?.();
		if (!enqueue) {
			if (sessions.length) this.logger.warn('Message queue unavailable; install answer not delivered', { sessions: sessions.length });
			return;
		}
		for (const targetSession of sessions) {
			try {
				enqueue({ content, conversationId: NOTE_CONVERSATION_ID, source: MESSAGE_SOURCES.SYSTEM_EVENT, targetSession });
			} catch (error) {
				this.logger.warn('Failed to enqueue the install answer', { targetSession, error: error instanceof Error ? error.message : String(error) });
			}
		}
	}
}
