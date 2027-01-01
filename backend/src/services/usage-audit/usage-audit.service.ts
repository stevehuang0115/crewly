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
 * - context per model call far above what the work needs;
 * - status relayed around a shared file (see audit-coordination), and a hub
 *   member most messages pass through.
 *
 * Each finding carries a proposal and its estimated saving, routed by who may
 * change it. WHICH stages exist (who writes, who reviews, who must approve or
 * publish, quality gates) is the owner's rule (`ask-owner`). HOW stages hand
 * off (a message or a shared queue file plus a scheduled check, batching, who
 * is notified, a direct hand-off instead of one through a hub) is the lead's
 * (`update-team-norm`), even when the pipeline itself is an owner skill — as
 * long as no stage, review or gate is removed or skipped. The audit never
 * changes anything itself; adopted proposals are followed up (`followUps`).
 *
 * @module services/usage-audit/usage-audit.service
 */

import { brandText } from '../../../../config/brand.js';
import { USAGE_AUDIT_CONSTANTS as C } from '../../constants.js';
import { redactSecrets } from '../../utils/secret-redactor.js';
import { cleanText, cut } from '../usage-ledger/excerpt.js';
import type { AttributedTranscript } from '../usage/usage-backfill.service.js';
import { classifyStatusRelay, edgeTotals, findHub, hubRoute, relayLabel, slug, type RelayKind, type RelayTopic, type StatusRelay } from './audit-coordination.js';
import { PROMPT_KINDS, type PromptKind } from './audit-prompt.js';
import { readPromptTurns, type PromptTurn } from './audit-transcript.reader.js';
import type { UsageAuditAdoption } from './usage-audit-adoptions.store.js';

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
	/** The team's adopted proposals (default: none) */
	adoptions?: (teamId: string) => Promise<UsageAuditAdoption[]>;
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
	/** Stable id within a report (`usage-audit --adopt <id>`) */
	id: string;
	/** The finding it answers */
	findingId: string;
	/** Key in `report.measures` that a follow-up compares (the waste this proposal targets) */
	measureKey: string;
	/** What that measure counts, in words */
	measureLabel: string;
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
	/** status-relay: the relay messages grouped by edge and by file */
	groups?: { byEdge: RelayGroup[]; byFile: RelayFileTotals[] };
}

/** Status-relay messages on one sender → recipient edge about one file. */
export interface RelayGroup {
	from: string;
	to: string;
	fromSession: string;
	toSession: string;
	/** The shared file (grouping key); absent when no message of the pair named one */
	file?: string;
	messages: number;
	tokens: number;
	/** Of `messages`: asking the recipient to act (queue, review) / reporting it was done */
	requests: number;
	reports: number;
	/** The most frequent topic */
	topic: RelayTopic;
}

/** Status-relay messages about one file. */
export interface RelayFileTotals {
	file: string;
	messages: number;
	tokens: number;
}

/** Who messages whom. */
export interface CoordinationReport {
	/** Sender → recipient, busiest (tokens) first */
	edges: Array<{ from: string; to: string; fromSession: string; toSession: string; messages: number; tokens: number }>;
	/** The member in more than HUB_SHARE of the colleague messages, if any */
	hub: { name: string; session: string; messages: number; share: number; tokens: number } | null;
	/** Colleague messages and their tokens per completed work item in the window (null: none completed) */
	perDeliverable: { completedWorkItems: number; messages: number; tokens: number } | null;
	/** Status relay totals (the finding has the groups) */
	statusRelay: { messages: number; tokens: number };
}

/** How an adopted proposal is doing. */
export interface AuditFollowUp {
	proposalId: string;
	normId?: string;
	findingId: string;
	measureKey: string;
	metric: string;
	adoptedAt: string;
	baselineDailyTokens: number;
	currentDailyTokens: number;
	/** (current − baseline) / baseline; null when the baseline was 0 */
	change: number | null;
	verdict: 'better' | 'unchanged' | 'worse' | 'no-data';
	/** The window starts before the adoption, so part of it is the old behaviour */
	windowStartsBeforeAdoption: boolean;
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
	coordination: CoordinationReport;
	/** Tokens in the window of every measure a proposal targets (`finding:<id>`, `relay:<…>`, `hub:<session>`, `context-over`) */
	measures: Record<string, number>;
	/** Adopted proposals: baseline vs now */
	followUps: AuditFollowUp[];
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
		const titles: Record<string, string> = {};
		/** A team-norm proposal answering a finding; its follow-up measure is the finding's tokens unless named. */
		const norm = (
			findingId: string,
			normId: string,
			action: string,
			saving: number,
			savingBasis: string,
			measure?: { id?: string; key: string; label: string },
		): AuditProposal => ({
			id: measure?.id ?? findingId,
			findingId,
			measureKey: measure?.key ?? `finding:${findingId}`,
			measureLabel: measure?.label ?? titles[findingId] ?? findingId,
			route: 'team-norm',
			via: 'update-team-norm',
			normId,
			action,
			estimatedSavingTokens: Math.max(0, Math.round(saving)),
			savingBasis,
		});
		Object.assign(titles, {
			'noop-wakes': 'Wakes that changed nothing',
			'ack-replies': 'Acknowledgements',
			'no-reply-wakes': 'Marked FYI / no reply needed, still woke the recipient',
			'duplicate-deliveries': 'Same message delivered twice',
			'batchable-messages': 'Messages that could have been one',
			'handoff-chains': 'Long hand-off chains on one work item',
			'status-relay': 'Status relayed around a shared file',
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
			finding('noop-wakes', titles['noop-wakes'], 'colleague messages the recipient handled in one model call without using a tool', noop, (tokens) => [
				norm('noop-wakes', 'colleague-messages', 'Information that needs no action goes out as FYI (send-message --fyi where available) or waits for the next real hand-off; do not message a colleague who has nothing to do with it.', tokens, WHOLE),
			]),
		);
		findings.push(
			finding('ack-replies', titles['ack-replies'], `colleague messages that only acknowledge (收到 / 好的 / Got it / Thanks …, at most ${C.ACK_MAX_CHARS} characters)`, acks, (tokens) => [
				norm('ack-replies', 'colleague-messages', 'No acknowledgement messages. Silence means received; reply only with a result, a question or a refusal.', tokens, WHOLE),
			]),
		);
		findings.push(
			finding('no-reply-wakes', titles['no-reply-wakes'], 'colleague messages that say FYI, 不用回, 无需再做 or "no reply needed"', noReply, (tokens) => [
				norm('no-reply-wakes', 'colleague-messages', 'A message that needs no answer is sent with send-message --fyi (delivered without a wake, where available) or folded into the next message that does need one.', tokens, WHOLE),
			]),
		);
		findings.push(
			finding('duplicate-deliveries', titles['duplicate-deliveries'], 'identical colleague messages delivered again to the same agent', dups, (tokens) => [
				norm('duplicate-deliveries', 'colleague-messages', brandText('Before re-sending, check whether the first message was delivered (it was, unless send-message failed). If nobody re-sent it, report the double delivery as a Crewly bug.'), tokens, WHOLE),
			]),
		);
		findings.push(
			finding(
				'batchable-messages',
				titles['batchable-messages'],
				`a second message from the same sender to the same recipient within ${Math.round(C.BATCH_WINDOW_MS / 60_000)} minutes, with no reply in between`,
				batchable,
				() => [norm('batchable-messages', 'colleague-messages', 'Collect before sending: one message per hand-off, and reviewers send all comments on a draft in one message.', wakeCost(batchable), WAKE)],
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
			titles['handoff-chains'],
			`colleague messages on a work item beyond ${C.MESSAGES_PER_HOP} per sender → recipient hop (hand-off and result)`,
			excessTurns,
			() => {
				const top = topItems[0];
				const skills = [...new Set(topItems.flatMap((w) => w.ownerSkills))];
				const label = top ? `"${top.title ?? top.firstMessage ?? top.workItemId.slice(0, 8)}"` : '';
				// HOW the stages hand off is the lead's, even inside an owner skill's pipeline.
				const out: AuditProposal[] = [
					norm(
						'handoff-chains',
						'handoffs',
						top && top.hops > 0
							? `Keep every stage of the work behind ${label} (${top.messages} messages over ${top.hops} hops${skills.length > 0 ? `; stages set by ${skills.join(', ')}` : ''}) but change how they hand off: ` +
									'each stage records its result in the work\'s shared file (queue or review list) and the next stage picks it up there, on a scheduled check or with ONE hand-off message; ' +
									'nobody reports status back per item, and questions and review comments go out collected in one message. No stage, review or gate is removed or skipped.'
							: 'One status message per stage of a work item: hand it off once, report the result once. Questions and review comments are collected, not sent one by one.',
						wakeCost(excessTurns),
						WAKE,
					),
				];
				// WHICH stages exist is the owner's.
				if (top && top.hops > 0) {
					const perHop = Math.round(top.tokens / top.hops);
					out.push({
						id: 'handoff-chains:stages',
						findingId: 'handoff-chains',
						measureKey: 'finding:handoff-chains',
						measureLabel: titles['handoff-chains'],
						route: 'ask-owner',
						via: 'ask-owner',
						action:
							`Fewer stages in the pipeline behind work item ${top.workItemId.slice(0, 8)} ${label} (${top.messages} messages over ${top.hops} hops): merge review or release steps, ` +
							'or let a small change go live without the whole chain again. Which stages exist is an owner-set rule, so the owner decides; how they hand off is already the team-norm proposal.',
						estimatedSavingTokens: perHop,
						savingBasis: "per hop removed, in this window: the work item's message tokens divided by its hops",
						...(skills.length > 0 ? { ownerSkills: skills } : {}),
					});
				}
				return out;
			},
		);
		findings.push(chain);

		// Coordination: who messages whom, a hub, and status relayed around a shared file.
		const coordMessages = colleague.map((t) => ({ from: t.sender ?? '?', to: t.session, tokens: t.tokens }));
		const edges = edgeTotals(coordMessages);
		const hub = findHub(coordMessages);
		const relay = this.statusRelay(colleague, nameOf, (untilMs - sinceMs) / DAY_MS);
		const relayFinding = finding(
			'status-relay',
			titles['status-relay'],
			'short colleague messages that point at or report state a shared file already holds (they name a repo file such as *.md / *.json, or use queue / publish / review wording with a commit hash or row number), and report no problem',
			relay.turns,
			() => relay.proposals.map((p) => norm('status-relay', p.normId, p.action, p.saving, p.basis, { id: p.id, key: p.measureKey, label: p.measureLabel })),
		);
		relayFinding.groups = { byEdge: relay.byEdge.slice(0, C.MAX_RELAY_GROUPS), byFile: relay.byFile.slice(0, C.MAX_RELAY_GROUPS) };
		findings.push(relayFinding);
		const hubProposals: AuditProposal[] = [];
		if (hub) {
			const route = hubRoute(hub.session, edges);
			const hubWakes = colleague.filter((t) => t.session === hub.session);
			const avgWake = hubWakes.length > 0 ? wakeCost(hubWakes) / hubWakes.length : 0;
			if (route && route.passThrough >= C.STATUS_RELAY_MIN_MESSAGES && avgWake > 0) {
				const [h, x, y] = [nameOf(hub.session), nameOf(route.into.from), nameOf(route.out.to)];
				hubProposals.push(
					norm(
						'status-relay',
						'handoff-routing',
						`${h} is in ${Math.round(hub.share * 100)}% of the team's colleague messages (${hub.messages} of ${colleague.length}, ${formatTokens(hub.tokens)}). ` +
							`Routine hand-offs run ${x} → ${h} (${route.into.messages}) and ${h} → ${y} (${route.out.messages}). Route them directly between the two stages: ` +
							`${x} hands off to ${y} (or records it in the shared file ${y} checks), and ${h} is told only about exceptions and follows the shared file instead of relaying. No stage, review or gate changes.`,
						route.passThrough * avgWake,
						`${h}'s average wake (first model call) times the messages that only pass through (the smaller of the two edges)`,
						{ id: `hub:${slug(h)}`, key: `hub:${hub.session}`, label: `colleague messages ${h} sends or receives` },
					),
				);
			}
		}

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
								'context-size',
								`Keep each member's context under ${formatTokens(C.CONTEXT_TARGET_TOKENS)}: start a fresh session (hand-over note) between unrelated work items instead of letting it compact, and keep long logs and diffs out of messages.`,
								contextOver,
								`the context above ${formatTokens(C.CONTEXT_TARGET_TOKENS)} in every model call`,
								{ key: 'context-over', label: `context above ${formatTokens(C.CONTEXT_TARGET_TOKENS)} per model call` },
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

		const all = [...findings.flatMap((f) => f.proposals), ...hubProposals];
		const flagged = new Set<PromptTurn>([...noop, ...acks, ...noReply, ...dups, ...batchable, ...excessTurns, ...relay.turns]);
		const measures: Record<string, number> = { 'context-over': Math.round(contextOver), ...relay.measures };
		for (const f of findings) measures[`finding:${f.id}`] = f.tokens;
		if (hub) measures[`hub:${hub.session}`] = hub.tokens;
		const coordination: CoordinationReport = {
			edges: edges.slice(0, C.MAX_EDGES).map((e) => ({ from: nameOf(e.from === '?' ? undefined : e.from), to: nameOf(e.to), fromSession: e.from, toSession: e.to, messages: e.messages, tokens: e.tokens })),
			hub: hub ? { name: nameOf(hub.session), ...hub } : null,
			perDeliverable:
				deliverables.completedWorkItems > 0
					? {
							completedWorkItems: deliverables.completedWorkItems,
							messages: Math.round((colleague.length / deliverables.completedWorkItems) * 10) / 10,
							tokens: Math.round(sum(colleague) / deliverables.completedWorkItems),
						}
					: null,
			statusRelay: { messages: relay.turns.length, tokens: sum(relay.turns) },
		};
		const adopted = this.deps.adoptions ? await this.deps.adoptions(team.id).catch(() => [] as UsageAuditAdoption[]) : [];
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
			coordination,
			measures,
			followUps: [],
			flaggedMessageTokens: sum([...flagged]),
			summary: '',
			notes: [
				'Tokens are raw: input + cache read + cache write + output, each model call counted once, charged to the prompt that started the turn.',
				'Findings overlap (an acknowledgement is often also a wake that changed nothing); flaggedMessageTokens counts each turn once.',
				'Savings are estimates for this window (each proposal says how it was estimated). Merging messages saves the wake, not the work, so batching and hand-off savings count only the first model call of each flagged message.',
				'Which stages exist (who writes, reviews, approves or publishes; quality gates) is the owner\'s rule: those proposals are ask-owner. How stages hand off (message vs shared file plus a scheduled check, batching, who is notified, direct hand-off instead of through a hub) is the team lead\'s (update-team-norm), even inside an owner skill, as long as no stage, review or gate is removed or skipped.',
				'Status relay is a conservative heuristic: short messages that name a shared repo file or use queue / publish / review wording with a commit hash or row number, and report no problem. Its schedule-check savings subtract the cost of the checks.',
			],
		};
		report.followUps = followUpsFor(report, adopted);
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

	/**
	 * Status relay (see audit-coordination for the heuristic): the relay
	 * messages, grouped by edge and by file, and the proposals.
	 *
	 * Per pair of members, each member asked to act on one file (queue,
	 * review) gets "check the file on a schedule"; the reports it sends back
	 * to the requester (whatever file they name) belong to that proposal. It
	 * saves the wake of every request plus the whole turn of every report
	 * sent back, minus the scheduled checks (window days x checks per day x
	 * the actor's average wake). Reports left over (nobody asked) get "stop
	 * reporting; the file is the record", saving the whole turn of each.
	 * Fewer than {@link C.STATUS_RELAY_MIN_MESSAGES} messages, or a net
	 * saving that is not positive, makes no proposal (groups stay listed).
	 *
	 * @param colleague - Colleague turns
	 * @param nameOf - Session → display name
	 * @param days - Window length in days
	 * @returns Turns, groups, proposals and measures
	 */
	private statusRelay(
		colleague: PromptTurn[],
		nameOf: (s: string | undefined) => string,
		days: number,
	): {
		turns: PromptTurn[];
		byEdge: RelayGroup[];
		byFile: RelayFileTotals[];
		proposals: Array<{ id: string; normId: string; action: string; saving: number; basis: string; measureKey: string; measureLabel: string }>;
		measures: Record<string, number>;
	} {
		const relays = new Map<PromptTurn, StatusRelay>();
		for (const t of colleague) {
			if (!t.sender) continue;
			const r = classifyStatusRelay(t.body ?? '');
			if (r) relays.set(t, r);
		}
		const turns = [...relays.keys()];
		const pairKey = (t: PromptTurn): string => [t.sender ?? '?', t.session].sort().join('~');
		// A relay that names no file belongs to the file its pair names most.
		const pairFiles = new Map<string, Map<string, number>>();
		for (const [t, r] of relays) {
			if (!r.file) continue;
			const m = pairFiles.get(pairKey(t)) ?? new Map<string, number>();
			m.set(r.file, (m.get(r.file) ?? 0) + 1);
			pairFiles.set(pairKey(t), m);
		}
		const dominant = (pair: string): string | undefined => [...(pairFiles.get(pair) ?? new Map<string, number>()).entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
		const fileOf = (t: PromptTurn): string | undefined => relays.get(t)?.file ?? dominant(pairKey(t));
		const sum = (list: PromptTurn[]): number => list.reduce((x, t) => x + t.tokens, 0);
		const wake = (list: PromptTurn[]): number => list.reduce((x, t) => x + t.firstCallTokens, 0);
		const topTopic = (list: PromptTurn[], kind?: RelayKind): RelayTopic => {
			const counts = new Map<RelayTopic, number>();
			for (const t of list) {
				const r = relays.get(t);
				if (r && (!kind || r.kind === kind)) counts.set(r.topic, (counts.get(r.topic) ?? 0) + 1);
			}
			return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'status';
		};

		// By edge (directed) and file.
		const edgeGroups = new Map<string, PromptTurn[]>();
		for (const t of turns) {
			const key = `${t.sender}>${t.session}|${fileOf(t) ?? ''}`;
			edgeGroups.set(key, [...(edgeGroups.get(key) ?? []), t]);
		}
		const byEdge: RelayGroup[] = [...edgeGroups.values()]
			.map((list) => {
				const t0 = list[0];
				const file = fileOf(t0);
				return {
					from: nameOf(t0.sender),
					to: nameOf(t0.session),
					fromSession: t0.sender ?? '?',
					toSession: t0.session,
					...(file ? { file } : {}),
					messages: list.length,
					tokens: sum(list),
					requests: list.filter((t) => relays.get(t)?.kind === 'request').length,
					reports: list.filter((t) => relays.get(t)?.kind === 'report').length,
					topic: topTopic(list),
				};
			})
			.sort((a, b) => b.tokens - a.tokens);
		const fileTotals = new Map<string, RelayFileTotals>();
		for (const t of turns) {
			const file = fileOf(t) ?? '(no file named)';
			const f = fileTotals.get(file) ?? { file, messages: 0, tokens: 0 };
			f.messages += 1;
			f.tokens += t.tokens;
			fileTotals.set(file, f);
		}
		const byFile = [...fileTotals.values()].sort((a, b) => b.tokens - a.tokens);

		// Proposals, per pair of members: one per member asked to act on one file
		// (with the reports it sends back, whatever file they name), then one per
		// member that only reports.
		const pairs = new Map<string, PromptTurn[]>();
		for (const t of turns) pairs.set(pairKey(t), [...(pairs.get(pairKey(t)) ?? []), t]);
		const proposals: Array<{ id: string; normId: string; action: string; saving: number; basis: string; measureKey: string; measureLabel: string }> = [];
		const measures: Record<string, number> = {};
		const checksPerDay = (24 * 60) / C.STATUS_RELAY_CHECK_MINUTES;
		const kindOf = (t: PromptTurn): RelayKind | undefined => relays.get(t)?.kind;
		const byCount = <T,>(list: T[], key: (x: T) => string): Array<[string, T[]]> => {
			const m = new Map<string, T[]>();
			for (const x of list) m.set(key(x), [...(m.get(key(x)) ?? []), x]);
			return [...m.entries()].sort((x, y) => y[1].length - x[1].length);
		};
		for (const [pair, list] of pairs) {
			const pairNames = [...new Set(list.flatMap((t) => [nameOf(t.sender), nameOf(t.session)]))].sort();
			const used = new Set<PromptTurn>();
			const emit = (file: string | undefined, suffix: string, members: PromptTurn[], fields: { topic: RelayTopic; action: string; saving: number; basis: string }): void => {
				const measureKey = `relay:${pair}|${file ?? ''}${suffix}`;
				measures[measureKey] = sum(members);
				if (members.length < C.STATUS_RELAY_MIN_MESSAGES || fields.saving <= 0) return;
				proposals.push({
					id: `status-relay:${pairNames.map(slug).join('-')}:${slug(file ?? 'shared')}${suffix}`,
					normId: `handoff-${slug(file ?? fields.topic)}`,
					measureKey,
					measureLabel: `status relay between ${pairNames.join(' and ')} about ${file ?? 'a shared file'}`,
					action: fields.action,
					saving: fields.saving,
					basis: fields.basis,
				});
			};
			for (const [key, asked] of byCount(list.filter((t) => kindOf(t) === 'request'), (t) => `${t.session}|${fileOf(t) ?? ''}`)) {
				const actor = asked[0].session;
				const file = key.slice(actor.length + 1) || undefined;
				const requester = byCount(asked, (t) => t.sender ?? '?')[0][0];
				const reportsBack = list.filter((t) => !used.has(t) && kindOf(t) === 'report' && t.sender === actor && t.session === requester);
				for (const t of reportsBack) used.add(t);
				const fileText = file ?? 'the shared queue file';
				const [a, r] = [nameOf(actor), nameOf(requester)];
				const topic = topTopic(asked, 'request');
				const verb = topic === 'review' ? 'review' : topic === 'queue' ? 'publish' : 'act on';
				const backFiles = [...new Set(reportsBack.map(fileOf).filter((f): f is string => !!f && f !== file))];
				const back =
					reportsBack.length > 0
						? `, and sends back ${reportsBack.length} '${relayLabel(topTopic(reportsBack, 'report'))}' reports (${formatTokens(sum(reportsBack))}${backFiles.length > 0 ? `, about ${backFiles.join(', ')}` : ''})`
						: '';
				const checkCost = days * checksPerDay * (wake(asked) / asked.length);
				emit(file, '', [...asked, ...reportsBack], {
					topic,
					action:
						`${a} gets ${asked.length} '${relayLabel(topic)}' messages from ${r} about ${fileText} (${formatTokens(sum(asked))})${back}. ` +
						`Have ${a} check ${fileText} on a schedule (schedule-check every ${C.STATUS_RELAY_CHECK_MINUTES} min) and ${verb} what is listed there; ` +
						`${r} records each item in ${fileText} and stops messaging per item${reportsBack.length > 0 ? `; ${a} records results in ${[file, ...backFiles].filter(Boolean).join(' / ') || 'the file'} instead of reporting back` : ''}. No stage, review or gate changes.`,
					saving: wake(asked) + sum(reportsBack) - checkCost,
					basis: `the wake (first model call) of every request plus the whole turn of every report sent back, minus ${C.STATUS_RELAY_CHECK_MINUTES}-minute checks over the window at ${a}'s average wake`,
				});
			}
			const leftover = list.filter((t) => !used.has(t) && kindOf(t) === 'report');
			for (const [key, reports] of byCount(leftover, (t) => `${t.sender ?? '?'}|${fileOf(t) ?? ''}`)) {
				const reporter = reports[0].sender ?? '?';
				const file = key.slice(reporter.length + 1) || undefined;
				const fileText = file ?? 'the shared file';
				const [rp, ls] = [nameOf(reporter), nameOf(reports[0].session)];
				emit(file, ':reports', reports, {
					topic: topTopic(reports),
					action:
						`${ls} gets ${reports.length} '${relayLabel(topTopic(reports))}' messages from ${rp} about ${fileText} (${formatTokens(sum(reports))}). ` +
						`${fileText} already records it: ${rp} updates ${fileText} and stops reporting each item; ${ls} reads ${fileText} when it needs the state. No stage, review or gate changes.`,
					saving: sum(reports),
					basis: 'the whole turn of every report (the file already holds what it says)',
				});
			}
		}
		proposals.sort((a, b) => b.saving - a.saving);
		return { turns, byEdge, byFile, proposals, measures };
	}
}

/**
 * Exact length of a report's window in days.
 *
 * @param r - Report
 * @returns Days (at least a tiny positive number)
 */
function windowDays(r: Pick<UsageAuditReport, 'window'>): number {
	const ms = Date.parse(r.window.until) - Date.parse(r.window.since);
	return Number.isFinite(ms) && ms > 0 ? ms / DAY_MS : 1;
}

/**
 * Compare every adopted proposal's measure with its baseline: daily tokens
 * now (this report's window) against daily tokens over the window it was
 * adopted from. Worse is a rise of more than
 * {@link C.FOLLOW_UP_WORSE_MARGIN}; better a fall of more than
 * {@link C.FOLLOW_UP_BETTER_MARGIN}. A report with no turns says nothing
 * (`no-data`).
 *
 * @param report - The current audit
 * @param adoptions - The team's adoptions
 * @returns Follow-ups, worst first
 *
 * @example
 * ```typescript
 * followUpsFor(report, [{ measureKey: 'finding:ack-replies', baselineDailyTokens: 1000, ... }]);
 * // [{ currentDailyTokens: 400, change: -0.6, verdict: 'better', ... }]
 * ```
 */
export function followUpsFor(report: Pick<UsageAuditReport, 'window' | 'measures' | 'totals'>, adoptions: readonly UsageAuditAdoption[]): AuditFollowUp[] {
	const days = windowDays(report);
	const since = Date.parse(report.window.since);
	const order = { worse: 0, 'no-data': 1, unchanged: 2, better: 3 } as const;
	return adoptions
		.map((a): AuditFollowUp => {
			const base = a.baselineDailyTokens;
			const current = Math.round((report.measures[a.measureKey] ?? 0) / days);
			const change = base > 0 ? Math.round(((current - base) / base) * 1000) / 1000 : null;
			let verdict: AuditFollowUp['verdict'];
			if (report.totals.turns === 0) verdict = 'no-data';
			else if (change === null) verdict = current > 0 ? 'worse' : 'unchanged';
			else if (change > C.FOLLOW_UP_WORSE_MARGIN) verdict = 'worse';
			else if (change < -C.FOLLOW_UP_BETTER_MARGIN) verdict = 'better';
			else verdict = 'unchanged';
			return {
				proposalId: a.proposalId,
				...(a.normId ? { normId: a.normId } : {}),
				findingId: a.findingId,
				measureKey: a.measureKey,
				metric: a.metric,
				adoptedAt: a.adoptedAt,
				baselineDailyTokens: base,
				currentDailyTokens: current,
				change,
				verdict,
				windowStartsBeforeAdoption: since < Date.parse(a.adoptedAt),
			};
		})
		.sort((x, y) => order[x.verdict] - order[y.verdict]);
}

/**
 * The adoption records for a proposal id, or for every proposal written
 * under a norm id, with their baselines taken from this report.
 *
 * @param report - The audit the lead acted on
 * @param ref - Proposal id or norm id
 * @param adoptedBy - Who records it
 * @param adoptedAt - When (ISO)
 * @returns Records (empty when nothing matches)
 */
export function adoptionsFor(
	report: Pick<UsageAuditReport, 'window' | 'measures' | 'proposals'>,
	ref: string,
	adoptedBy: string,
	adoptedAt: string,
): UsageAuditAdoption[] {
	const all = [...report.proposals.teamLead, ...report.proposals.askOwner];
	const byId = all.filter((p) => p.id === ref);
	const matches = byId.length > 0 ? byId : all.filter((p) => p.normId === ref);
	const days = windowDays(report);
	return matches.map((p) => ({
		proposalId: p.id,
		...(p.normId ? { normId: p.normId } : {}),
		findingId: p.findingId,
		measureKey: p.measureKey,
		metric: p.measureLabel,
		baselineDailyTokens: Math.round((report.measures[p.measureKey] ?? 0) / days),
		baselineWindow: { since: report.window.since, until: report.window.until, days: Math.round(days * 10) / 10 },
		adoptedAt,
		adoptedBy,
	}));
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
		line('status-relay', 'Status relayed around a shared file (queue / review / live)'),
	]) {
		if (l) out.push(l);
	}
	const co = r.coordination;
	if (co && co.edges.length > 0) {
		out.push(`Who messages whom: ${co.edges.slice(0, 3).map((e) => `${e.from} → ${e.to} ${e.messages} (${formatTokens(e.tokens)})`).join('; ')}.`);
	}
	if (co?.hub) out.push(`Hub: ${co.hub.name} is in ${pct(co.hub.share)} of colleague messages (${co.hub.messages}, ${formatTokens(co.hub.tokens)}).`);
	const relayFiles = f('status-relay')?.groups?.byFile ?? [];
	if (relayFiles.length > 0) out.push(`Relay by file: ${relayFiles.slice(0, 3).map((x) => `${x.file} ${x.messages} (${formatTokens(x.tokens)})`).join('; ')}.`);
	if (co?.perDeliverable) {
		out.push(`Per completed work item: ${co.perDeliverable.messages} colleague messages, ${formatTokens(co.perDeliverable.tokens)} of their tokens (${co.perDeliverable.completedWorkItems} completed).`);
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
	if (r.followUps && r.followUps.length > 0) {
		out.push('Adopted changes (tokens per day, baseline → now):');
		for (const u of r.followUps) {
			const ch = u.change === null ? '' : ` (${u.change > 0 ? '+' : ''}${Math.round(u.change * 100)}%)`;
			const tag = u.verdict === 'worse' ? 'WORSE: ' : u.verdict === 'no-data' ? 'no data: ' : '';
			const mixed = u.windowStartsBeforeAdoption ? ' [window includes days before adoption]' : '';
			const advice = u.verdict === 'worse' ? ` Revert or revise norm ${u.normId ?? u.proposalId}.` : '';
			out.push(`- ${tag}[${u.proposalId}] ${u.metric}: ${formatTokens(u.baselineDailyTokens)} → ${formatTokens(u.currentDailyTokens)}${ch}${mixed}.${advice}`);
		}
	}
	if (r.proposals.teamLead.length > 0) {
		out.push('You can change (update-team-norm, then usage-audit --adopt <id>):');
		for (const p of r.proposals.teamLead) out.push(`- [${p.id} → norm ${p.normId}] ${p.action} Saves ~${formatTokens(p.estimatedSavingTokens)}.`);
	}
	if (r.proposals.askOwner.length > 0) {
		out.push('Ask the owner (ask-owner, owner-set rule):');
		for (const p of r.proposals.askOwner) out.push(`- [${p.id}] ${p.action} ~${formatTokens(p.estimatedSavingTokens)} per hop.${p.ownerSkills ? ` Owner skills: ${p.ownerSkills.join(', ')}.` : ''}`);
	}
	return out.join('\n');
}
