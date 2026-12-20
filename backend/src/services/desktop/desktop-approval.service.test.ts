/**
 * Tests for owner approval of irreversible desktop actions.
 *
 * What has to hold: nothing runs before the owner says yes; a yes lets the
 * same agent do the same thing once; a no stays a no; and the owner's own
 * action is not held.
 */

import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DESKTOP_APPROVAL_CONSTANTS } from '../../constants';
import type { OwnerDecision } from '../../types/decision.types';
import type { PrebuiltAsk } from '../decisions/decision.service';
import { BrowserApprovalService } from '../browser/browser-approval.service';
import { DesktopApprovalService, isDesktopHoldId, issueOwnerPass, takeOwnerPass, type DesktopCheckInput } from './desktop-approval.service';

jest.mock('../activity/activity-log.service', () => ({ recordActivity: jest.fn() }));

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as never;

const SEND: DesktopCheckInput = {
	agentSession: 'vera-1',
	action: 'click-ref',
	target: 'click "Send"',
	where: 'Mail',
	matched: 'send',
	fingerprint: 'fp-send',
};

let dir: string;
let now: number;
let asks: PrebuiltAsk[];
let askFails: boolean;
let service: DesktopApprovalService;

/** The card of the n-th ask, as the decision service would hand it back settled. */
function settled(index: number, status: OwnerDecision['status'], chosenKey?: string): OwnerDecision {
	const ask = asks[index]!;
	return { id: `D-${index + 1}`, status, ...(chosenKey ? { chosenKey } : {}), browser: ask.browser } as unknown as OwnerDecision;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'desktop-approval-'));
	now = 1_800_000_000_000;
	asks = [];
	askFails = false;
	service = new DesktopApprovalService({
		store: DesktopApprovalService.storeInHome(dir, () => now),
		decisions: () => ({
			askPrebuilt: async (ask) => {
				if (askFails) throw new Error('no place to post');
				asks.push(ask);
				return { id: `D-${asks.length}` } as unknown as OwnerDecision;
			},
		}),
		agentNameOf: async () => 'Vera',
		now: () => now,
		logger,
	});
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe('asking', () => {
	it('holds the action and asks the owner with a card that defaults to No', async () => {
		const result = await service.check(SEND);
		expect(result.state).toBe('pending');
		expect(isDesktopHoldId(result.id)).toBe(true);
		expect(asks).toHaveLength(1);
		const ask = asks[0]!;
		expect(ask).toMatchObject({ kind: 'browser_action', sensitive: 'browser_action', asker: 'vera-1', defaultKey: 'b', yesKey: 'a' });
		expect(ask.title).toBe('Desktop · Vera is waiting for your OK');
		expect(ask.question).toContain('Vera wants to click "Send" in Mail');
		expect(ask.browser).toMatchObject({ agentSession: 'vera-1', agentName: 'Vera', pendingId: result.id, target: 'click "Send"', matched: 'send' });
		expect(ask.deadline.getTime()).toBe(now + DESKTOP_APPROVAL_CONSTANTS.DEADLINE_MS);
	});

	it('does not ask twice while the first card is open', async () => {
		const first = await service.check(SEND);
		const again = await service.check(SEND);
		expect(again).toMatchObject({ state: 'pending', id: first.id });
		expect(asks).toHaveLength(1);
	});

	it('asks separately for a different action and for another agent', async () => {
		await service.check(SEND);
		await service.check({ ...SEND, fingerprint: 'fp-delete', target: 'click "Delete"', matched: 'delete' });
		await service.check({ ...SEND, agentSession: 'luna-1' });
		expect(asks).toHaveLength(3);
	});

	it('says the owner cannot be asked when decision cards are not running', async () => {
		const offline = new DesktopApprovalService({ store: DesktopApprovalService.storeInHome(dir), decisions: () => null, logger });
		expect((await offline.check(SEND)).state).toBe('unavailable');
	});

	it('says so when the card could not be made, and leaves nothing pending', async () => {
		askFails = true;
		expect((await service.check(SEND)).state).toBe('unavailable');
		askFails = false;
		expect((await service.check(SEND)).state).toBe('pending');
		expect(asks).toHaveLength(1);
	});

	it('cuts what the skill sent to one short line', async () => {
		await service.check({ ...SEND, target: `click "${'x'.repeat(500)}\nnew line"` });
		expect(asks[0]!.browser!.target.length).toBeLessThanOrEqual(DESKTOP_APPROVAL_CONSTANTS.MAX_FIELD_CHARS);
		expect(asks[0]!.browser!.target).not.toContain('\n');
	});
});

describe('the answer', () => {
	it('"Let it" lets the same action through exactly once', async () => {
		await service.check(SEND);
		const note = await service.onSettled(settled(0, 'resolved', 'a'));
		expect(note).toContain('[DESKTOP] The owner said Let it: click "Send" in Mail');
		expect((await service.check(SEND)).state).toBe('allowed');
		// Spent: the next attempt is a new question.
		expect((await service.check(SEND)).state).toBe('pending');
		expect(asks).toHaveLength(2);
	});

	it('an approval is for that agent and that action only', async () => {
		await service.check(SEND);
		await service.onSettled(settled(0, 'resolved', 'a'));
		expect((await service.check({ ...SEND, agentSession: 'luna-1' })).state).toBe('pending');
		expect((await service.check({ ...SEND, fingerprint: 'fp-delete' })).state).toBe('pending');
		expect((await service.check(SEND)).state).toBe('allowed');
	});

	it('two retries at once cannot both spend one approval', async () => {
		await service.check(SEND);
		await service.onSettled(settled(0, 'resolved', 'a'));
		const [a, b] = await Promise.all([service.check(SEND), service.check(SEND)]);
		expect([a.state, b.state].sort()).toEqual(['allowed', 'pending']);
	});

	it('an approval not used in time is gone', async () => {
		await service.check(SEND);
		await service.onSettled(settled(0, 'resolved', 'a'));
		now += DESKTOP_APPROVAL_CONSTANTS.GRANT_TTL_MS + 1;
		expect((await service.check(SEND)).state).toBe('pending');
		expect(asks).toHaveLength(2);
	});

	it('an approval survives a restart', async () => {
		await service.check(SEND);
		await service.onSettled(settled(0, 'resolved', 'a'));
		const restarted = new DesktopApprovalService({ store: DesktopApprovalService.storeInHome(dir, () => now), decisions: () => null, now: () => now, logger });
		expect((await restarted.check(SEND)).state).toBe('allowed');
		expect((await restarted.check(SEND)).state).toBe('unavailable');
	});

	it('"No" is told to the agent and remembered for a while without a new card', async () => {
		await service.check(SEND);
		const note = await service.onSettled(settled(0, 'resolved', 'b'));
		expect(note).toContain('The owner said No');
		expect((await service.check(SEND)).state).toBe('rejected');
		expect(asks).toHaveLength(1);
		now += DESKTOP_APPROVAL_CONSTANTS.REFUSAL_MEMORY_MS + 1;
		expect((await service.check(SEND)).state).toBe('pending');
		expect(asks).toHaveLength(2);
	});

	it('no answer by the deadline is No', async () => {
		await service.check(SEND);
		const note = await service.onSettled(settled(0, 'defaulted'));
		expect(note).toContain('so the answer is No');
		expect((await service.check(SEND)).state).toBe('rejected');
	});

	it('a withdrawn card tells the agent nothing and approves nothing', async () => {
		await service.check(SEND);
		expect(await service.onSettled(settled(0, 'cancelled'))).toBeNull();
		expect((await service.check(SEND)).state).toBe('pending');
	});

	it('an expired card asks the agent to redo the step', async () => {
		await service.check(SEND);
		expect(await service.onSettled(settled(0, 'expired'))).toContain('expired');
		expect((await service.check(SEND)).state).toBe('pending');
	});

	it('settles once: a second answer changes nothing', async () => {
		await service.check(SEND);
		await service.onSettled(settled(0, 'resolved', 'b'));
		expect(await service.onSettled(settled(0, 'resolved', 'a'))).toBeNull();
		expect((await service.check(SEND)).state).toBe('rejected');
	});

	it('ignores a card that is not a desktop hold', async () => {
		const browserCard = { id: 'D-9', status: 'resolved', chosenKey: 'a', browser: { pendingId: 'abc-123' } } as unknown as OwnerDecision;
		expect(await service.onSettled(browserCard)).toBeNull();
	});
});

describe('the owner\'s own action', () => {
	it('a pass works once', () => {
		const pass = issueOwnerPass(now);
		expect(takeOwnerPass(pass, now)).toBe(true);
		expect(takeOwnerPass(pass, now)).toBe(false);
	});

	it('a pass expires', () => {
		const pass = issueOwnerPass(now);
		expect(takeOwnerPass(pass, now + DESKTOP_APPROVAL_CONSTANTS.OWNER_PASS_TTL_MS + 1)).toBe(false);
	});

	it('a made-up or missing pass is refused', () => {
		issueOwnerPass(now);
		expect(takeOwnerPass('anything', now)).toBe(false);
		expect(takeOwnerPass('', now)).toBe(false);
		expect(takeOwnerPass(undefined, now)).toBe(false);
	});
});

describe('the card kind is shared with held browser actions', () => {
	afterEach(() => DesktopApprovalService.setInstance(null));

	it('the browser handler hands a desktop card to this service', async () => {
		DesktopApprovalService.setInstance(service);
		const browser = new BrowserApprovalService({ store: { get: jest.fn() }, sessions: {}, decisions: () => null, canAskInSlack: () => false, tellAgent: jest.fn(), logger } as never);
		await service.check(SEND);
		const note = await browser.onSettled(settled(0, 'resolved', 'a'));
		expect(note).toContain('[DESKTOP] The owner said Let it');
		expect((await service.check(SEND)).state).toBe('allowed');
	});

	it('a desktop card with no desktop service running tells the agent nothing', async () => {
		const browser = new BrowserApprovalService({ store: { get: jest.fn() }, sessions: {}, decisions: () => null, canAskInSlack: () => false, tellAgent: jest.fn(), logger } as never);
		await service.check(SEND);
		expect(await browser.onSettled(settled(0, 'resolved', 'a'))).toBeNull();
	});
});
