import { WORKTREE_JANITOR_CONSTANTS } from '../../constants.js';
import { extractWorkRefs, findHeldMatches, type HoldTicketView } from '../project-tickets/ticket-hold.js';
import { StorageService } from '../core/storage.service.js';
import { ProjectTicketService } from '../project-tickets/project-ticket.service.js';
import { TaskPoolService } from '../task-pool/task-pool.service.js';
import { buildUnmergedNotice, defaultResolveLeadSessions, pruneUnmergedState, shouldNotifyUnmerged, type UnmergedWorktreeFacts } from './worktree-unmerged-notice.js';

const FACTS: UnmergedWorktreeFacts = {
	path: '/w/wt-crew257',
	branch: 'feat/gmail-approve',
	commitsNotOnMain: 3,
	defaultRef: 'origin/main',
	pushed: true,
	sizeBytes: null,
};

const HELD: HoldTicketView = {
	id: 'CREW-257',
	title: 'Gmail approve card',
	labels: [],
	description: '',
	log: ['t · orc · HOLD: PR #1138: do not merge'],
};

describe('buildUnmergedNotice', () => {
	it('asks to merge when nothing is held', () => {
		const text = buildUnmergedNotice(FACTS);
		expect(text).toContain('3 commits not on origin/main, pushed');
		expect(text).toContain('Please merge it to main');
	});

	it('names the hold and never asks to merge held work', () => {
		const hold = findHeldMatches(extractWorkRefs('PR #1138'), [HELD])[0];
		const text = buildUnmergedNotice(FACTS, hold);
		expect(text).toContain('CREW-257');
		expect(text).not.toContain('Please merge it to main');
	});
});

describe('notice state', () => {
	const { UNMERGED_NOTICE_MIN_AGE_MS: AGE, UNMERGED_NOTICE_INTERVAL_MS: INTERVAL } = WORKTREE_JANITOR_CONSTANTS;
	const now = 10 * INTERVAL + 10 * AGE;

	it('waits for old enough commits and the interval', () => {
		expect(shouldNotifyUnmerged({}, 'p', null, now)).toBe(false);
		expect(shouldNotifyUnmerged({}, 'p', now, now)).toBe(false);
		expect(shouldNotifyUnmerged({}, 'p', now - AGE, now)).toBe(true);
		expect(shouldNotifyUnmerged({ p: now - 1 }, 'p', now - AGE, now)).toBe(false);
		expect(shouldNotifyUnmerged({ p: now - INTERVAL }, 'p', now - AGE, now)).toBe(true);
	});

	it('prunes entries older than the interval', () => {
		expect(pruneUnmergedState({ old: now - INTERVAL, fresh: now - 1 }, now)).toEqual({ fresh: now - 1 });
	});
});

describe('defaultResolveLeadSessions (CREW-2105)', () => {
	const team = (id: string, ...names: string[]) => ({
		id,
		projectIds: ['p1'],
		leaderIds: [`${id}-0`],
		members: names.map((name, n) => ({ id: `${id}-${n}`, name, sessionName: `${id}-${name.toLowerCase()}`, role: 'developer' })),
	});
	const marketing = team('marketing', 'Ella', 'Iris');
	const product = team('product', 'Sam', 'Leo', 'Iris');

	function world(opts: { teams?: unknown[]; tickets?: unknown[]; items?: unknown[] } = {}): void {
		jest.spyOn(StorageService, 'getInstance').mockReturnValue({
			getProjects: async () => [{ id: 'p1', path: '/repo' }],
			getTeams: async () => opts.teams ?? [marketing, product],
		} as unknown as StorageService);
		jest.spyOn(ProjectTicketService, 'getInstance').mockReturnValue({
			list: async () => ({ tickets: opts.tickets ?? [] }),
		} as unknown as ProjectTicketService);
		jest.spyOn(TaskPoolService, 'getInstance').mockReturnValue({
			getAllItems: async () => opts.items ?? [],
		} as unknown as TaskPoolService);
	}
	afterEach(() => jest.restoreAllMocks());

	const ticket = { id: 'CREW-2066', team: 'product', assignee: null };

	it.each([
		['ticket id in the folder', '/repo/.crewly/worktrees/ava-crew-2066', 'fix/x'],
		['wt- folder', '/w/wt-crew2066', 'fix/x'],
		['ticket id in the branch', '/w/some', 'fix/crew-2066-x'],
	])('the ticket team wins over the first team: %s', async (_n, path, branch) => {
		world({ tickets: [ticket] });
		expect(await defaultResolveLeadSessions('/repo', path, branch)).toEqual(['product-sam']);
	});

	it('does not match a longer ticket number', async () => {
		world({ tickets: [ticket] });
		expect(await defaultResolveLeadSessions('/repo', '/w/x', 'fix/crew-20661')).toEqual([]);
	});

	it.each([
		['folder is the WorkItem id', '/repo/.crewly/worktrees/abc-1', null, { id: 'abc-1' }],
		['wi/<id> branch', '/w/x', 'wi/abc-1', { id: 'abc-1' }],
		['recorded worktree path', '/w/x', null, { id: 'z', metadata: { worktree: { path: '/w/x' } } }],
	])('the WorkItem team: %s', async (_n, path, branch, item) => {
		world({ items: [{ ...item, target: 'product-leo' }] });
		expect(await defaultResolveLeadSessions('/repo', path, branch)).toEqual(['product-sam']);
	});

	it('the team of the member named in the folder', async () => {
		world();
		expect(await defaultResolveLeadSessions('/repo', '/w/leo-2066', 'fix/due-tz')).toEqual(['product-sam']);
	});

	it.each([
		['no clue', '/w/old-thing'],
		['a name two teams share', '/w/iris-thing'],
	])('several teams and %s: nobody, so the orchestrator is told', async (_n, path) => {
		world();
		expect(await defaultResolveLeadSessions('/repo', path, 'feat/y')).toEqual([]);
	});

	it('one team on the project: its lead', async () => {
		world({ teams: [marketing] });
		expect(await defaultResolveLeadSessions('/repo', '/w/old-thing', null)).toEqual(['marketing-ella']);
	});
});
