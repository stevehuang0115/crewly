import { handOffRecurringChange, isApprovedChange, recurringSchedules, scheduleOfDecision, subjectTermsOf, termsOf, type RecurringSchedule } from './recurring-change-handoff.js';
import fixtures from './recurring-change-handoff.fixtures.json';
import labels from './recurring-change-handoff.labels.json';
import type { OwnerDecision } from '../../types/decision.types.js';
import type { Trigger } from '../../types/v2/trigger.types.js';

const BRIEF: RecurringSchedule = { triggerId: 't-1', label: 'daily-tech-brief 科技晨报', owner: 'ella' };

function decision(over: Partial<OwnerDecision> = {}): OwnerDecision {
	return {
		id: 'D-203',
		question: '从明天起 科技晨报 只发 summary 加 app 链接，不再发全文，可以吗？',
		options: [
			{ key: 'a', label: 'Yes, summary and link' },
			{ key: 'b', label: 'No, keep the full text' },
		],
		defaultKey: 'a',
		deadline: new Date().toISOString(),
		requestedBy: 'atlas',
		asker: 'atlas',
		status: 'resolved',
		chosenKey: 'a',
		...over,
	} as OwnerDecision;
}

describe('recurring change hand-off (crewly#1137)', () => {
	it('termsOf takes Latin words and CJK bigrams', () => {
		const t = termsOf('Daily brief 科技晨报');
		expect(t).toEqual(new Set(['daily', 'brief', '科技', '技晨', '晨报']));
	});

	it('recurringSchedules keeps only active cron triggers with a target', () => {
		const base = { id: 't', type: 'time', status: 'active', config: { type: 'time', cronExpression: '0 8 * * *' }, name: 'brief', action: { createWorkItem: { target: 'ella', title: 'morning' } } };
		const rows = recurringSchedules([
			base,
			{ ...base, id: 'paused', status: 'paused' },
			{ ...base, id: 'oneshot', config: { type: 'time', delayMs: 5 } },
			{ ...base, id: 'notarget', action: {} },
		] as unknown as Trigger[]);
		expect(rows).toEqual([{ triggerId: 't', label: 'brief morning', owner: 'ella' }]);
	});

	it('a declined or pending answer is not an approved change', () => {
		expect(isApprovedChange(decision())).toBe(true);
		expect(isApprovedChange(decision({ chosenKey: 'b' }))).toBe(false);
		expect(isApprovedChange(decision({ status: 'open' }))).toBe(false);
		expect(isApprovedChange(decision({ chosenKey: undefined, answerText: '先不' }))).toBe(false);
		expect(isApprovedChange(decision({ chosenKey: undefined, answerText: '可以 明天就是给我一个summary' }))).toBe(true);
	});

	it('matches the schedule the question names, never one the asker runs', () => {
		expect(scheduleOfDecision(decision(), [BRIEF])).toBe(BRIEF);
		expect(scheduleOfDecision(decision({ asker: 'ella', requestedBy: 'ella' }), [BRIEF])).toBeNull();
		expect(scheduleOfDecision(decision({ question: 'Should the invoice export run on Mondays?' }), [BRIEF])).toBeNull();
	});

	it('assigns the change to the schedule owner and tells the asker', async () => {
		const assign = jest.fn().mockResolvedValue(true);
		const line = await handOffRecurringChange(decision(), { listSchedules: () => [BRIEF], assign });
		expect(assign).toHaveBeenCalledWith(BRIEF, expect.stringContaining('Yes, summary and link'), expect.objectContaining({ id: 'D-203' }));
		expect(line).toContain('ella');
	});

	it('does nothing for a decline, no match, a failed assign or a throwing dependency', async () => {
		const assign = jest.fn().mockResolvedValue(true);
		expect(await handOffRecurringChange(decision({ chosenKey: 'b' }), { listSchedules: () => [BRIEF], assign })).toBeNull();
		expect(await handOffRecurringChange(decision(), { listSchedules: () => [], assign })).toBeNull();
		expect(await handOffRecurringChange(decision(), { listSchedules: () => [BRIEF], assign: async () => false })).toBeNull();
		expect(await handOffRecurringChange(decision(), { listSchedules: () => { throw new Error('x'); }, assign })).toBeNull();
		expect(assign).not.toHaveBeenCalled();
	});

	describe('anonymized cards that were wrongly linked to unrelated jobs (2026-10)', () => {
		const jobs: RecurringSchedule[] = [
			{ triggerId: '809619f3', label: labels['owner-weekly-review'], owner: 'atlas-runner' },
			{ triggerId: '8e8feaf6', label: labels['listings-pr-watch'], owner: 'grace-runner' },
		];
		const cards = fixtures as unknown as OwnerDecision[];

		it('uses all 7 recorded card shapes', () => {
			expect(cards.map((c) => c.id)).toEqual(['D-700', 'D-703', 'D-714', 'D-719', 'D-720', 'D-721', 'D-723']);
		});

		it.each(['D-700', 'D-703', 'D-714', 'D-719', 'D-720', 'D-721', 'D-723'])('%s concerns neither job: no hand-off', (id) => {
			const card = cards.find((c) => c.id === id)!;
			expect(scheduleOfDecision(card, jobs)).toBeNull();
		});

		it('a card that names the job still matches it', () => {
			const card = decision({ question: 'Owner weekly review: drop the time section from it?', asker: 'ella', requestedBy: 'ella' });
			expect(scheduleOfDecision(card, jobs)?.triggerId).toBe('809619f3');
			const watch = decision({ question: 'Should the listings-pr-watch job also check the PRs on weekends?', asker: 'ella', requestedBy: 'ella' });
			expect(scheduleOfDecision(watch, jobs)?.triggerId).toBe('8e8feaf6');
		});
	});

	describe('when-words are not a subject (D-747: two unrelated 8am jobs)', () => {
		// Synthetic text only: a job whose name starts with "every morning", and a card about something else at the same hour.
		const morningJob: RecurringSchedule = { triggerId: 'cad-1', label: 'ledger-check 每天早上：核对账本，到期的逐条对答案', owner: 'runner-a' };
		const otherCard = (over: Partial<OwnerDecision> = {}) => decision({
			id: 'D-SYN',
			question: '没事的那一项就不写 — 这样可以吗？',
			options: [{ key: 'a', label: 'Yes', detail: '每天早上 8 点，在这个频道发一条当天安排，由小王来写' }, { key: 'b', label: 'No' }],
			asker: 'ella',
			requestedBy: 'ella',
			...over,
		});

		it('subjectTermsOf drops cadence and weekday words in both scripts', () => {
			expect(subjectTermsOf('每天早上 Daily ledger-check on Monday morning 周五')).toEqual(new Set(['ledger', 'check']));
		});

		it('"every morning" alone does not hand a card to another job', () => {
			expect(scheduleOfDecision(otherCard(), [morningJob])).toBeNull();
		});

		it('the same cadence plus the job subject still matches', () => {
			const card = otherCard({ question: 'Should the ledger check 每天早上 only post the mismatches?', options: [{ key: 'a', label: 'Yes' }, { key: 'b', label: 'No' }] });
			expect(scheduleOfDecision(card, [morningJob])?.triggerId).toBe('cad-1');
		});

		it('a daily English job name is matched by its subject, not by "daily"', () => {
			const job: RecurringSchedule = { triggerId: 'cad-2', label: 'daily-tech-brief Daily tech brief: post it', owner: 'runner-b' };
			expect(scheduleOfDecision(otherCard({ question: 'Should the daily standup note move to 9am?', options: [{ key: 'a', label: 'Yes' }] }), [job])).toBeNull();
			expect(scheduleOfDecision(otherCard({ question: 'Make the tech brief shorter?', options: [{ key: 'a', label: 'Yes' }] }), [job])?.triggerId).toBe('cad-2');
		});
	});

	describe('permission cards and filler words (CREW-1981)', () => {
		// Synthetic text shaped like the misrouted cards: a browser approval (D-689) and an app access request (D-709).
		const jobs: RecurringSchedule[] = [
			{ triggerId: 'r-1', label: 'daily-report-draft-v1 Draft the nightly report entry for the owner review', owner: 'vera' },
			{ triggerId: 'r-2', label: 'claim-check Check whether the runner can claim work items after the next release', owner: 'vera' },
		];
		const browser = decision({ id: 'D-689', kind: 'browser_action', asker: 'owen', requestedBy: 'owen', question: 'Run a script on the report page after typing a draft for the owner review?', options: [{ key: 'a', label: 'Let it' }, { key: 'b', label: 'No' }] });
		const app = decision({ id: 'D-709', kind: 'app_collaborator', asker: 'pia', requestedBy: 'pia', question: 'Let the video team work in the app "orders"? Pia asked.', options: [{ key: 'a', label: 'Allow', detail: "they can read and write this app's data after the next release, claim items and check them" }, { key: 'b', label: 'Do not allow' }] });

		it.each([browser, app, decision({ sensitive: 'publish' })])('$id $kind$sensitive is never handed off, whatever its words', async (card) => {
			const assign = jest.fn().mockResolvedValue(true);
			expect(await handOffRecurringChange(card, { listSchedules: () => [...jobs, BRIEF], assign })).toBeNull();
			expect(assign).not.toHaveBeenCalled();
		});

		it('function words alone never match a job, even without the kind check', () => {
			const filler = decision({ asker: 'pia', requestedBy: 'pia', question: 'Can the team work on this after the next one, and whether you want it?', options: [{ key: 'a', label: 'Yes' }] });
			expect(scheduleOfDecision(filler, jobs)).toBeNull();
			expect(scheduleOfDecision({ ...app, kind: undefined, options: [{ key: 'a', label: 'Allow' }] }, jobs)).toBeNull();
			expect(subjectTermsOf('The team can work with this 可以 这个')).toEqual(new Set(['team']));
		});

		it("another team's job needs most of its name, not just three shared words", async () => {
			const job: RecurringSchedule = { triggerId: 'x-1', label: 'invoice ledger export reconcile archive mismatch summary', owner: 'vera' };
			const card = decision({ question: 'Should the invoice ledger export skip drafts?', options: [{ key: 'a', label: 'Yes' }] });
			const run = (teams: Record<string, string>) => handOffRecurringChange(card, { listSchedules: () => [job], teamOf: async (s) => teams[s], assign: async () => true });
			expect(await run({ atlas: 't1', vera: 't1' })).toContain('vera');
			expect(await run({ atlas: 't1', vera: 't2' })).toBeNull();
			expect(await run({})).toBeNull();
		});

		it("another team's job is still reached when the card names it", async () => {
			const assign = jest.fn().mockResolvedValue(true);
			expect(await handOffRecurringChange(decision(), { listSchedules: () => [BRIEF], teamOf: async (s) => s, assign })).toContain('ella');
		});
	});
});
