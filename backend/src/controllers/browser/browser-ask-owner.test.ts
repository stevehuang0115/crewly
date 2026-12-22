/**
 * POST /api/browser/ask-owner: an agent asks the owner to take the browser.
 */

import type { Request, Response } from 'express';
import { askOwnerForBrowser, setOwnerAskDeliver } from './browser.controller.js';
import { getBrowserSessions } from '../../services/browser/browser-session.service.js';

jest.mock('../../services/core/logger.service.js', () => ({
	LoggerService: {
		getInstance: () => ({
			createComponentLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
		}),
	},
}));

/** A response that records what was answered. */
function answer(): { res: Response; status: () => number; body: () => { success: boolean; error?: string; data?: { link: string; delivered: boolean; next: string; notDelivered?: string } } } {
	let code = 200;
	let sent: unknown;
	const res = {
		status(c: number) {
			code = c;
			return res;
		},
		json(b: unknown) {
			sent = b;
			return res;
		},
	} as unknown as Response;
	return { res, status: () => code, body: () => sent as never };
}

const ask = (session: string | undefined, reason?: unknown): Request =>
	({ headers: session ? { 'x-agent-session': session } : {}, body: reason === undefined ? {} : { reason }, params: {}, query: {} }) as unknown as Request;

describe('POST /api/browser/ask-owner', () => {
	const deliver = jest.fn();

	beforeEach(() => {
		deliver.mockReset().mockResolvedValue({ ok: true });
		setOwnerAskDeliver(deliver);
		getBrowserSessions().noteAction({ agentSession: 'eve', tool: 'navigate', params: { url: 'https://shop.test/login' } });
	});

	afterEach(() => {
		setOwnerAskDeliver(null);
		getBrowserSessions().endSession('eve');
	});

	it('posts the ask as the agent, with a link that takes control, and tells the agent to wait', async () => {
		const out = answer();
		await askOwnerForBrowser(ask('eve', '网站要你手机上的验证码，请输入后把浏览器交还给我。'), out.res);

		expect(out.status()).toBe(200);
		const link = 'https://crewlyai.com/portal/next/browser?session=eve&take=1';
		expect(deliver).toHaveBeenCalledWith('eve', `网站要你手机上的验证码，请输入后把浏览器交还给我。\n\n[打开浏览器并接管](${link})`);
		expect(out.body().data).toMatchObject({ link, delivered: true });
		expect(out.body().data?.next).toMatch(/Stop and wait/);
		// The Browser page shows why it was asked.
		expect(getBrowserSessions().getSession('eve')?.ownerAsk?.reason).toContain('验证码');
		expect(getBrowserSessions().getSession('eve')?.control).toBe('agent');
	});

	it('hands the agent the link to send itself when the ask could not be posted', async () => {
		deliver.mockResolvedValue({ ok: false, error: 'no conversation to answer in' });
		const out = answer();
		await askOwnerForBrowser(ask('eve', 'Please log in.'), out.res);

		expect(out.status()).toBe(200);
		expect(out.body().data).toMatchObject({ delivered: false, notDelivered: 'no conversation to answer in' });
		expect(out.body().data?.next).toContain('https://crewlyai.com/portal/next/browser?session=eve&take=1');
	});

	it('is not an error for the agent when the delivery throws', async () => {
		deliver.mockRejectedValue(new Error('slack down'));
		const out = answer();
		await askOwnerForBrowser(ask('eve', 'Please log in.'), out.res);
		expect(out.body().data).toMatchObject({ delivered: false, notDelivered: 'slack down' });
	});

	it('needs to know who asks, what for, and a browser to hand over', async () => {
		const anonymous = answer();
		await askOwnerForBrowser(ask(undefined, 'Please log in.'), anonymous.res);
		expect([anonymous.status(), anonymous.body().error]).toEqual([400, 'agent_session_required']);

		const silent = answer();
		await askOwnerForBrowser(ask('eve', '   '), silent.res);
		expect([silent.status(), silent.body().error]).toEqual([400, 'reason_required']);

		const nowhere = answer();
		await askOwnerForBrowser(ask('finn', 'Please log in.'), nowhere.res);
		expect([nowhere.status(), nowhere.body().error]).toEqual([404, 'no_browser_session']);
		expect(deliver).not.toHaveBeenCalled();
	});
});
