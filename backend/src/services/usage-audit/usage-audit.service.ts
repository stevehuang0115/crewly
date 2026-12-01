/**
 * Team usage audit: which of a team's tokens should not have been spent,
 * and what the team lead can change about it.
 *
 * `usage-report` answers "how many tokens went where". This answers "which
 * of them were waste": every turn of every member's Claude Code transcript
 * is charged to the prompt that started it, and the colleague messages among
 * those prompts are checked for the patterns the owner's manual audit found
 * (2026-11-30, ~40% of all tokens were colleague-message wakes):
 *
 * - wakes the recipient handled in one model call without using a tool;
 * - acknowledgements (收到 / 好的 / Got it / Thanks);
 * - messages marked FYI / no reply needed that still woke the recipient;
 * - the identical message delivered twice to the same agent;
 * - several messages from one sender to one recipient within half an hour;
 * - work items whose hand-offs took far more messages than hops;
 * - context per model call far above what the work needs.
 *
 * Each finding carries a proposal and its estimated saving, routed by who may
 * change it: how the team communicates is the lead's (`update-team-norm`);
 * a pipeline or rule the owner set (an owner skill such as a writing and
 * review pipeline) is the owner's (`ask-owner`). The audit never changes
 * anything itself.
 *
 * @module services/usage-audit/usage-audit.service
 */

import { USAGE_AUDIT_CONSTANTS as C } from '../../constants.js';
import { redactSecrets } from '../../utils/secret-redactor.js';
import { cleanText, cut } from '../usage-ledger/excerpt.js';
import type { AttributedTranscript } from '../usage/usage-backfill.service.js';
import { PROMPT_KINDS, type PromptKind } from './audit-prompt.js';
import { readPromptTurns, type PromptTurn } from './audit-transcript.reader.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The team being audited. */
export interface AuditTeam {
	id: string;
	name: string;
	members: Array<{ session: string; name: string }>;
}

/** Usage of one ledger unit (ticket) in one hour. */
export interface AuditUnitUsage {
	hourMs: number;
	agent: string;
	team?: string;
	/** Raw tokens (input incl. cached + output), share applied */
	tokens: number;
}

/** A ledger unit (ticket / request) as the audit needs it. */
export interface AuditUnit {
	unitId: string;
	ticketId?: string;
	title?: string;
	team?: string;
	closedAt?: string;
	closedStatus?: string;
	agents: string[];
	usage: AuditUnitUsage[];
}

/** A work item as the audit needs it. */
export interface AuditWorkItem {
	id: string;
	title: string;
	status: string;
	/** Agent session or team that ran it */
	target?: string;
	completedAt?: string;
	description?: string;
}

/** Where the audit reads from (tests inject fakes). */
export interface UsageAuditDeps {
	/** Transcripts the live transcript sync attributed to a session */
	transcripts: () => Promise<AttributedTranscript[]>;
	/** Ledger units (the data usage-report uses) */
	units: () => Promise<AuditUnit[]>;
	workItems: () => Promise<AuditWorkItem[]>;
	/** Names of skills the owner wrote (their rules are the owner's to change) */
	ownerSkills: (team: AuditTeam) => Promise<string[]>;
	/** Transcript reader (default: {@link readPromptTurns}) */
	readTurns?: (file: string, session: string, sinceMs: number, untilMs: number) => Promise<PromptTurn[]>;
	now?: () => number;
}

/** What to audit. */
export interface UsageAuditQuery {
	team: AuditTeam;
	sinceMs: number;
	untilMs: number;
}

/** Who may act on a proposal. */
export type ProposalRoute = 'team-norm' | 'ask-owner';

/** A concrete change and what it would save. */
export interface AuditProposal {
	route: ProposalRoute;
	/** The skill to use: `update-team-norm` or `ask-owner` */
	via: 'update-team-norm' | 'ask-owner';
	/** The change, in one or two sentences */
	action: string;
	/** Tokens the window would have saved */
	estimatedSavingTokens: number;
	/** How the saving was estimated */
	savingBasis: string;
	/** Team-norm proposals: the norm id to write it under (`update-team-norm --normId`) */
	normId?: string;
	/** Owner skills the change touches (ask-owner proposals) */
	ownerSkills?: string[];
}

/** One example turn of a finding. */
export interface AuditExample {
	agent: string;
	from?: string;
	at: string;
	tokens: number;
	workItemId?: string;
	excerpt: string;
}

/** One kind of waste. */
export interface AuditFinding {
	id: string;
	title: string;
	/** The measure, in words (what was counted) */
	metric: string;
	count: number;
	tokens: number;
	/** Of all the team's tokens in the window */
	share: number;
	examples: AuditExample[];
	proposals: AuditProposal[];
}

/** Totals of one prompt kind. */
export interface KindTotals {
	kind: PromptKind;
	turns: number;
	tokens: number;
	share: number;
}

/** One member's figures. */
export interface AgentAudit {
	session: string;
	name: string;
	tokens: number;
	share: number;
	turns: number;
	calls: number;
	avgContext: number;
	colleagueWakes: number;
	colleagueTokens: number;
	noopWakes: number;
	compactions: number;
	compactionTokens: number;
}

/** Colleague messages about one work item. */
export interface WorkItemAudit {
	workItemId: string;
	title?: string;
	status?: string;
	/** Start of the first message about it, when the work item itself is gone */
	firstMessage?: string;
	messages: number;
	tokens: number;
	/** Distinct sender → recipient pairs */
	hops: number;
	agents: string[];
	/** Messages beyond {@link C.MESSAGES_PER_HOP} per hop, and their tokens */
	excessMessages: number;
	excessTokens: number;
	ownerSkills: string[];
}

/** Cost per finished piece of work. */
export interface DeliverableAudit {
	completedWorkItems: number;
	tokensPerCompletedWorkItem: number | null;
	closedTickets: number;
	tokensPerClosedTicket: number | null;
	recentWorkItems: Array<{ id: string; title: string; completedAt?: string }>;
	tickets: Array<{ ticketId?: string; title: string; tokens: number }>;
}

/** Last 24 hours against the 7 days before them (ledger figures). */
export interface UsageTrend {
	last24h: number;
	avgPrev7d: number;
	ratio: number | null;
	jump: boolean;
}

/** The audit. */
export interface UsageAuditReport {
	team: { id: string; name: string };
	window: { since: string; until: string; days: number };
	coverage: { sessions: string[]; transcripts: number; ambiguousTranscripts: number };
	totals: { tokens: number; turns: number; calls: number; avgContext: number };
	byKind: KindTotals[];
	findings: AuditFinding[];
	agents: AgentAudit[];
	workItems: WorkItemAudit[];
	deliverables: DeliverableAudit;
	trend: UsageTrend;
	proposals: { teamLead: AuditProposal[]; askOwner: AuditProposal[] };
	/** Tokens of the turns any message finding flagged, each counted once */
	flaggedMessageTokens: number;
	summary: string;
	notes: string[];
}

/** Per-turn flags. */
interface Flags {
	noop: boolean;
	duplicate: boolean;
	batchable: boolean;
}

const share = (part: number, whole: number): number => (whole > 0 ? Math.round((part / whole) * 1000) / 1000 : 0);

/**
 * Short, redacted text for an example.
 *
 * @param text - Raw text
 * @returns Safe excerpt
 */
export function safeExcerpt(text: string): string {
	return cut(redactSecrets(cleanText(text)), C.EXAMPLE_CHARS);
}

/**
 * Token count for speech: `1.94B`, `141M`, `690k`.
 *
 * @param n - Tokens
 * @returns Short text
 */
export function formatTokens(n: number): string {
	if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
	if (n >= 1e6) return `${Math.round(n / 1e6)}M`;
	if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
	return String(Math.round(n));
}

/**
 * Owner skills named in a text.
 *
 * @param text - Text
 * @param skills - Skill names
 * @returns Names found
 */
function skillsIn(text: string, skills: readonly string[]): string[] {
	return skills.filter((s) => s.length >= 3 && text.includes(s));
}

/**
 * Builds audits.
 */
export class UsageAuditService {
	constructor(private readonly deps: UsageAuditDeps) {}

	/**
	 * Audit one team over a window.
	 *
	 * @param query - Team and window
	 * @returns The audit
	 */
	async audit(query: UsageAuditQuery): Promise<UsageAuditReport> {
		const { team, sinceMs, untilMs } = query;
		const now = this.deps.now?.() ?? Date.now();
		const [units, workItems, ownerSkills, attributed] = await Promise.all([
			this.deps.units().catch(() => [] as AuditUnit[]),
			this.deps.workItems().catch(() => [] as AuditWorkItem[]),
			this.deps.ownerSkills(team).catch(() => [] as string[]),
			this.deps.transcripts(),
		]);

		// Sessions: today's members, plus anyone the ledger credited to the team in the window (removed temp members).
		const names = new Map<string, string>(team.members.map((m) => [m.session, m.name]));
		const sessions = new Set(team.members.map((m) => m.session));
		for (const u of units) {
			for (const e of u.usage) {
				if (e.team === team.name && e.hourMs + HOUR_MS > sinceMs && e.hourMs < untilMs) sessions.add(e.agent);
			}
		}

		// Transcripts: only those attributed to exactly one session, and that session ours.
		const owners = new Map<string, Set<string>>();
		for (const t of attributed) owners.set(t.filePath, (owners.get(t.filePath) ?? new Set<string>()).add(t.sessionName));
		let ambiguous = 0;
		const files: Array<{ file: string; session: string }> = [];
		for (const [file, who] of owners) {
			const [session] = [...who];
			if (who.size > 1) {
				if ([...who].some((s) => sessions.has(s))) ambiguous += 1;
				continue;
			}
			if (sessions.has(session)) files.push({ file, session });
		}
		const read = this.deps.readTurns ?? readPromptTurns;
		const turns: PromptTurn[] = [];
		for (const f of files) turns.push(...(await read(f.file, f.session, sinceMs, untilMs)));
		turns.sort((a, b) => a.at - b.at);

		const total = turns.reduce((s, t) => s + t.tokens, 0);
		const calls = turns.reduce((s, t) => s + t.calls, 0);
		const contextSum = turns.reduce((s, t) => s + t.contextSum, 0);
		const nameOf = (s: string | undefined): string => (s ? (names.get(s) ?? s.replace(/^remote:/, '')) : '?');

		// Per-turn flags for colleague messages. A second message from S to R is
		// batchable only when R had not written to S in between (otherwise it is a
		// conversation) — which is known only when S's own transcript was read.
		const flags = new Map<PromptTurn, Flags>();
		const lastFrom = new Map<string, number>();
		const lastReply = new Map<string, number>();
		const delivered = new Set<string>();
		const readSessions = new Set(files.map((f) => f.session));
		for (const t of turns) {
			if (t.kind !== 'colleague') continue;
			const pair = `${t.sender ?? '?'}>${t.session}`;
			const prev = lastFrom.get(pair);
			const reply = lastReply.get(pair) ?? -1;
			const dupKey = `${t.session}|${t.bodyHash}`;
			flags.set(t, {
				noop: t.calls <= 1 && t.toolUses === 0,
				duplicate: delivered.has(dupKey),
				batchable: prev !== undefined && t.at - prev <= C.BATCH_WINDOW_MS && t.sender !== undefined && readSessions.has(t.sender) && reply < prev,
			});
			lastFrom.set(pair, t.at);
			if (t.sender) lastReply.set(`${t.session}>${t.sender}`, t.at);
			delivered.add(dupKey);
		}
		const colleague = turns.filter((t) => t.kind === 'colleague');

		const example = (t: PromptTurn): AuditExample => ({
			agent: nameOf(t.session),
			...(t.sender ? { from: nameOf(t.sender) } : {}),
			at: new Date(t.at).toISOString(),
			tokens: t.tokens,
			...(t.workItemId ? { workItemId: t.workItemId } : {}),
			excerpt: safeExcerpt(t.body ?? t.excerpt),
		});
		const examples = (list: PromptTurn[]): AuditExample[] => [...list].sort((a, b) => b.tokens - a.tokens).slice(0, C.MAX_EXAMPLES).map(example);
		const sum = (list: PromptTurn[]): number => list.reduce((s, t) => s + t.tokens, 0);
		const wakeCost = (list: PromptTurn[]): number => list.reduce((s, t) => s + t.firstCallTokens, 0);
		const WHOLE = 'the whole turn of every flagged message';
		const WAKE = 'the first model call of every flagged message (the wake and context re-read a merged message avoids)';
		const finding = (id: string, title: string, metric: string, list: PromptTurn[], proposals: (tokens: number) => AuditProposal[]): AuditFinding => {
			const tokens = sum(list);
			return { id, title, metric, count: list.length, tokens, share: share(tokens, total), examples: examples(list), proposals: list.length > 0 ? proposals(tokens) : [] };
		};
		const norm = (normId: string, action: string, saving: number, savingBasis: string): AuditProposal => ({
			route: 'team-norm',
			via: 'update-team-norm',
			normId,
			action,
			estimatedSavingTokens: Math.round(saving),
			savingBasis,
		});

		const noop = colleague.filter((t) => flags.get(t)?.noop);
		const acks = colleague.filter((t) => t.ack);
		const noReply = colleague.filter((t) => t.noReply);
		const dups = colleague.filter((t) => flags.get(t)?.duplicate);
		const batchable = colleague.filter((t) => flags.get(t)?.batchable);
		const compactions = turns.filter((t) => t.kind === 'compaction');
		const contextOver = turns.reduce((s, t) => s + t.contextOver, 0);

		const findings: AuditFinding[] = [];
		findings.push(
			finding(
				'colleague-wakes',
				'Colleague messages',
				'turns started by a message from another agent (every wake re-reads the whole context)',
				colleague,
				() => [],
			),
		);
		findings.push(
			finding('noop-wakes', 'Wakes that changed nothing', 'colleague messages the recipient handled in one model call without using a tool', noop, (tokens) => [
				norm('colleague-messages', 'Information that needs no action goes out as FYI (send-message --fyi where available) or waits for the next real hand-off; do not message a colleague who has nothing to do with it.', tokens, WHOLE),
			]),
		);
		findings.push(
			finding('ack-replies', 'Acknowledgements', `colleague messages that only acknowledge (收到 / 好的 / Got it / Thanks …, at most ${C.ACK_MAX_CHARS} characters)`, acks, (tokens) => [
				norm('colleague-messages', 'No acknowledgement messages. Silence means received; reply only with a result, a question or a refusal.', tokens, WHOLE),
			]),
		);
		findings.push(
			finding('no-reply-wakes', 'Marked FYI / no reply needed, still woke the recipient', 'colleague messages that say FYI, 不用回, 无需再做 or "no reply needed"', noReply, (tokens) => [
				norm('colleague-messages', 'A message that needs no answer is sent with send-message --fyi (delivered without a wake, where available) or folded into the next message that does need one.', tokens, WHOLE),
			]),
		);
		findings.push(
			finding('duplicate-deliveries', 'Same message delivered twice', 'identical colleague messages delivered again to the same agent', dups, (tokens) => [
				norm('colleague-messages', 'Before re-sending, check whether the first message was delivered (it was, unless send-message failed). If nobody re-sent it, report the double delivery as a Crewly bug.', tokens, WHOLE),
			]),
		);
		findings.push(
			finding(
				'batchable-messages',
				'Messages that could have been one',
				`a second message from the same sender to the same recipient within ${Math.round(C.BATCH_WINDOW_MS / 60_000)} minutes, with no reply in between`,
				batchable,
				() => [norm('colleague-messages', 'Collect before sending: one message per hand-off, and reviewers send all comments on a draft in one message.', wakeCost(batchable), WAKE)],
			),
		);

		// Work items: hand-off chains.
		const byItem = new Map<string, PromptTurn[]>();
		for (const t of colleague) if (t.workItemId) byItem.set(t.workItemId, [...(byItem.get(t.workItemId) ?? []), t]);
		const itemsById = new Map(workItems.map((w) => [w.id, w]));
		const itemAudits: WorkItemAudit[] = [];
		const excessTurns: PromptTurn[] = [];
		for (const [id, list] of byItem) {
			const perPair = new Map<string, PromptTurn[]>();
			for (const t of list) {
				const pair = `${t.sender ?? '?'}>${t.session}`;
				perPair.set(pair, [...(perPair.get(pair) ?? []), t]);
			}
			const excess = [...perPair.values()].flatMap((l) => l.slice(C.MESSAGES_PER_HOP));
			const wi = itemsById.get(id);
			const text = [wi?.title ?? '', wi?.description ?? '', ...list.map((t) => t.body ?? '')].join('\n');
			itemAudits.push({
				workItemId: id,
				...(wi ? { title: safeExcerpt(wi.title), status: wi.status } : { firstMessage: cut(safeExcerpt(list[0].body ?? list[0].excerpt), 60) }),
				messages: list.length,
				tokens: sum(list),
				hops: perPair.size,
				agents: [...new Set(list.flatMap((t) => [t.session, t.sender ?? '']).filter(Boolean))].map(nameOf),
				excessMessages: excess.length,
				excessTokens: sum(excess),
				ownerSkills: skillsIn(text, ownerSkills),
			});
			excessTurns.push(...excess);
		}
		itemAudits.sort((a, b) => b.messages - a.messages || b.tokens - a.tokens);
		const topItems = itemAudits.slice(0, C.MAX_WORK_ITEMS);
		const chain = finding(
			'handoff-chains',
			'Long hand-off chains on one work item',
			`colleague messages on a work item beyond ${C.MESSAGES_PER_HOP} per sender → recipient hop (hand-off and result)`,
			excessTurns,
			() => {
				const out: AuditProposal[] = [
					norm('handoffs', 'One status message per stage of a work item: hand it off once, report the result once. Questions and review comments are collected, not sent one by one.', wakeCost(excessTurns), WAKE),
				];
				const top = topItems[0];
				if (top && top.hops > 0) {
					const skills = [...new Set(topItems.flatMap((w) => w.ownerSkills))];
					const perHop = Math.round(top.tokens / top.hops);
					out.push({
						route: 'ask-owner',
						via: 'ask-owner',
						action:
							`Fewer stages in the pipeline behind work item ${top.workItemId.slice(0, 8)} "${top.title ?? top.firstMessage ?? ''}" (${top.messages} messages over ${top.hops} hops): merge review or release steps, ` +
							'and let a small change pass without restarting the whole chain. The stages are an owner-set rule, so the owner decides.',
						estimatedSavingTokens: perHop,
						savingBasis: 'per hop removed, in this window: the work item\'s message tokens divided by its hops',
						...(skills.length > 0 ? { ownerSkills: skills } : {}),
					});
				}
				return out;
			},
		);
		findings.push(chain);

		// Context size and compactions.
		const ctx: AuditFinding = {
			id: 'context-size',
			title: 'Context carried into every call',
			metric: `context per model call above ${formatTokens(C.CONTEXT_TARGET_TOKENS)}, and compaction continuations`,
			count: compactions.length,
			tokens: sum(compactions),
			share: share(sum(compactions), total),
			examples: [],
			proposals:
				contextOver > 0
					? [
							norm(
								'context-size',
								`Keep each member's context under ${formatTokens(C.CONTEXT_TARGET_TOKENS)}: start a fresh session (hand-over note) between unrelated work items instead of letting it compact, and keep long logs and diffs out of messages.`,
								contextOver,
								`the context above ${formatTokens(C.CONTEXT_TARGET_TOKENS)} in every model call`,
							),
						]
					: [],
		};
		findings.push(ctx);

		// Members.
		const agents: AgentAudit[] = [...new Set(turns.map((t) => t.session))].map((session) => {
			const mine = turns.filter((t) => t.session === session);
			const mineCalls = mine.reduce((s, t) => s + t.calls, 0);
			const col = mine.filter((t) => t.kind === 'colleague');
			const comp = mine.filter((t) => t.kind === 'compaction');
			const tokens = sum(mine);
			return {
				session,
				name: nameOf(session),
				tokens,
				share: share(tokens, total),
				turns: mine.length,
				calls: mineCalls,
				avgContext: mineCalls > 0 ? Math.round(mine.reduce((s, t) => s + t.contextSum, 0) / mineCalls) : 0,
				colleagueWakes: col.length,
				colleagueTokens: sum(col),
				noopWakes: col.filter((t) => flags.get(t)?.noop).length,
				compactions: comp.length,
				compactionTokens: sum(comp),
			};
		});
		agents.sort((a, b) => b.tokens - a.tokens);

		const byKind: KindTotals[] = PROMPT_KINDS.map((kind) => {
			const list = turns.filter((t) => t.kind === kind);
			return { kind, turns: list.length, tokens: sum(list), share: share(sum(list), total) };
		}).filter((k) => k.turns > 0);

		const deliverables = this.deliverables(team, sessions, units, workItems, sinceMs, untilMs, total);
		const trend = this.trend(team, units, now);

		const all = findings.flatMap((f) => f.proposals);
		const flagged = new Set<PromptTurn>([...noop, ...acks, ...noReply, ...dups, ...batchable, ...excessTurns]);
		const report: UsageAuditReport = {
			team: { id: team.id, name: team.name },
			window: { since: new Date(sinceMs).toISOString(), until: new Date(untilMs).toISOString(), days: Math.round(((untilMs - sinceMs) / DAY_MS) * 10) / 10 },
			coverage: { sessions: [...sessions].sort(), transcripts: files.length, ambiguousTranscripts: ambiguous },
			totals: { tokens: total, turns: turns.length, calls, avgContext: calls > 0 ? Math.round(contextSum / calls) : 0 },
			byKind,
			findings,
			agents,
			workItems: topItems,
			deliverables,
			trend,
			proposals: {
				teamLead: all.filter((p) => p.route === 'team-norm'),
				askOwner: all.filter((p) => p.route === 'ask-owner'),
			},
			flaggedMessageTokens: sum([...flagged]),
			summary: '',
			notes: [
				'Tokens are raw: input + cache read + cache write + output, each model call counted once, charged to the prompt that started the turn.',
				'Findings overlap (an acknowledgement is often also a wake that changed nothing); flaggedMessageTokens counts each turn once.',
				'Savings are estimates for this window (each proposal says how it was estimated). Merging messages saves the wake, not the work, so batching and hand-off savings count only the first model call of each flagged message.',
				'Proposals routed to ask-owner touch a pipeline or rule the owner set; the team lead does not change those itself.',
			],
		};
		if (files.length === 0) report.notes.push('No Claude Code transcript is attributed to this team in the window (members on other runtimes are not covered).');
		if (ambiguous > 0) report.notes.push(`${ambiguous} transcript(s) were attributed to more than one session and were skipped.`);
		report.summary = renderAuditText(report);
		return report;
	}

	/**
	 * Cost per finished piece of work.
	 *
	 * @param team - Team
	 * @param sessions - Its sessions
	 * @param units - Ledger units
	 * @param workItems - Work items
	 * @param sinceMs - Window start
	 * @param untilMs - Window end
	 * @param total - Team tokens in the window
	 * @returns Deliverables
	 */
	private deliverables(
		team: AuditTeam,
		sessions: Set<string>,
		units: AuditUnit[],
		workItems: AuditWorkItem[],
		sinceMs: number,
		untilMs: number,
		total: number,
	): DeliverableAudit {
		const inWindow = (iso?: string): boolean => {
			const ms = iso ? Date.parse(iso) : NaN;
			return Number.isFinite(ms) && ms >= sinceMs && ms < untilMs;
		};
		const doneItems = workItems
			.filter((w) => (C.DONE_WORK_ITEM_STATUSES as readonly string[]).includes(w.status))
			.filter((w) => !C.DERIVED_WORK_ITEM_MARKERS.some((m) => w.id.includes(m)))
			.filter((w) => w.target !== undefined && (sessions.has(w.target) || w.target === team.id || w.target === team.name))
			.filter((w) => inWindow(w.completedAt))
			.sort((a, b) => (b.completedAt ?? '').localeCompare(a.completedAt ?? ''));
		const tickets = units
			.filter((u) => u.closedStatus !== undefined && (C.DONE_TICKET_STATUSES as readonly string[]).includes(u.closedStatus) && inWindow(u.closedAt))
			.filter((u) => u.team === team.name || u.agents.some((a) => sessions.has(a)))
			.map((u) => ({ ticketId: u.ticketId, title: safeExcerpt(u.title ?? u.unitId), tokens: u.usage.reduce((s, e) => s + e.tokens, 0) }))
			.sort((a, b) => b.tokens - a.tokens);
		return {
			completedWorkItems: doneItems.length,
			tokensPerCompletedWorkItem: doneItems.length > 0 ? Math.round(total / doneItems.length) : null,
			closedTickets: tickets.length,
			tokensPerClosedTicket: tickets.length > 0 ? Math.round(total / tickets.length) : null,
			recentWorkItems: doneItems.slice(0, C.MAX_DELIVERABLES).map((w) => ({ id: w.id, title: safeExcerpt(w.title), completedAt: w.completedAt })),
			tickets: tickets.slice(0, C.MAX_DELIVERABLES).map((t) => (t.ticketId ? t : { title: t.title, tokens: t.tokens })),
		};
	}

	/**
	 * The team's last 24 hours against the 7 days before them, from the ledger.
	 *
	 * @param team - Team
	 * @param units - Ledger units
	 * @param now - Now (ms)
	 * @returns Trend
	 */
	private trend(team: AuditTeam, units: AuditUnit[], now: number): UsageTrend {
		let last = 0;
		let prev = 0;
		const prevDays = C.TREND_DAYS - 1;
		for (const u of units) {
			for (const e of u.usage) {
				if (e.team !== team.name) continue;
				const age = now - e.hourMs;
				if (age < 0) continue;
				if (age < DAY_MS) last += e.tokens;
				else if (age < (prevDays + 1) * DAY_MS) prev += e.tokens;
			}
		}
		const avg = prev / prevDays;
		const ratio = avg > 0 ? Math.round((last / avg) * 10) / 10 : null;
		return { last24h: Math.round(last), avgPrev7d: Math.round(avg), ratio, jump: ratio !== null && ratio > C.JUMP_RATIO };
	}
}

/**
 * The short text for the team lead (or to read out).
 *
 * @param r - Report
 * @returns Text
 */
export function renderAuditText(r: UsageAuditReport): string {
	const pct = (s: number): string => `${Math.round(s * 100)}%`;
	const f = (id: string): AuditFinding | undefined => r.findings.find((x) => x.id === id);
	const line = (id: string, label: string): string | null => {
		const x = f(id);
		return x && x.count > 0 ? `- ${label}: ${x.count} = ${formatTokens(x.tokens)} (${pct(x.share)})` : null;
	};
	const out: string[] = [];
	out.push(`Usage audit, ${r.team.name}, last ${r.window.days} days: ${formatTokens(r.totals.tokens)} tokens in ${r.totals.turns} turns, ${r.agents.length} agents.`);
	if (r.totals.turns === 0) {
		out.push('No turns found in the Claude Code transcripts of this team for the window.');
		return out.join('\n');
	}
	const col = f('colleague-wakes');
	if (col && col.count > 0) {
		out.push(`Colleague messages woke agents ${col.count} times = ${formatTokens(col.tokens)} (${pct(col.share)}), ~${formatTokens(col.tokens / col.count)} per wake.`);
	}
	for (const l of [
		line('noop-wakes', 'Changed nothing (one model call, no tool)'),
		line('ack-replies', 'Acknowledgements (收到/好的/Got it/Thanks)'),
		line('no-reply-wakes', 'Marked FYI / no reply needed, still woke'),
		line('duplicate-deliveries', 'Same message delivered twice'),
		line('batchable-messages', 'Second message to the same colleague within 30 min, no reply in between'),
		line('handoff-chains', `Hand-off messages beyond ${C.MESSAGES_PER_HOP} per hop`),
	]) {
		if (l) out.push(l);
	}
	out.push(`Flagged message turns, each counted once: ${formatTokens(r.flaggedMessageTokens)} (${pct(share(r.flaggedMessageTokens, r.totals.tokens))}).`);
	const top = r.workItems[0];
	if (top) {
		const label = top.title ? `"${top.title}"` : `${top.workItemId.slice(0, 8)} (first message: "${top.firstMessage ?? ''}")`;
		out.push(`Busiest work item: ${label} — ${top.messages} messages, ${formatTokens(top.tokens)}, ${top.hops} hops.`);
	}
	const comp = f('context-size');
	out.push(`Context: ${formatTokens(r.totals.avgContext)} per model call on average; ${comp?.count ?? 0} compaction continuations = ${formatTokens(comp?.tokens ?? 0)}.`);
	const d = r.deliverables;
	const per: string[] = [];
	if (d.tokensPerCompletedWorkItem !== null) per.push(`${d.completedWorkItems} completed work items, ${formatTokens(d.tokensPerCompletedWorkItem)} each`);
	if (d.tokensPerClosedTicket !== null) per.push(`${d.closedTickets} closed tickets, ${formatTokens(d.tokensPerClosedTicket)} each`);
	if (per.length > 0) out.push(`Per deliverable: ${per.join('; ')}.`);
	if (r.trend.jump) out.push(`Usage jump: last 24h ${formatTokens(r.trend.last24h)} is ${r.trend.ratio}x the 7-day daily average.`);
	if (r.proposals.teamLead.length > 0) {
		out.push('You can change (update-team-norm):');
		for (const p of r.proposals.teamLead) out.push(`- [${p.normId}] ${p.action} Saves ~${formatTokens(p.estimatedSavingTokens)}.`);
	}
	if (r.proposals.askOwner.length > 0) {
		out.push('Ask the owner (ask-owner, owner-set rule):');
		for (const p of r.proposals.askOwner) out.push(`- ${p.action} ~${formatTokens(p.estimatedSavingTokens)} per hop.${p.ownerSkills ? ` Owner skills: ${p.ownerSkills.join(', ')}.` : ''}`);
	}
	return out.join('\n');
}
