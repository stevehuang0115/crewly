/**
 * Tests for the place work belongs to.
 */

import { actionPlace, routeOfThreadRef, slackPlaceOfThreadRef } from './request-place.js';

const WORK = { slackChannelId: 'C0CONTENT', threadTs: '1798515213.243359' };
const at = (hms: string): number => Date.parse(`2026-12-31T${hms}Z`);

describe('slackPlaceOfThreadRef / routeOfThreadRef', () => {
	it('reads a Slack thread, and nothing else', () => {
		expect(slackPlaceOfThreadRef('slack:C0CONTENT:1798515213.243359')).toEqual(WORK);
		for (const ref of [undefined, null, '', 'slack:C0CONTENT', 'chatv2:room:msg', 'slack:C0CONTENT:abc']) expect(slackPlaceOfThreadRef(ref)).toBeNull();
	});

	it('names the conversation and thread that answer a request', () => {
		const conversationOf = (c: string) => (c === 'C0CONTENT' ? 'room-content' : null);
		expect(routeOfThreadRef('slack:C0CONTENT:1798515213.243359', conversationOf)).toEqual({ kind: 'owner', conversationId: 'room-content', thread: 'C0CONTENT:1798515213.243359' });
		expect(routeOfThreadRef('chatv2:room-1:msg-1', conversationOf)).toEqual({ kind: 'owner', conversationId: 'room-1', thread: 'msg-1' });
		expect(routeOfThreadRef('slack:C0OTHER:1798515213.243359', conversationOf)).toBeNull();
		expect(routeOfThreadRef(undefined, conversationOf)).toBeNull();
	});
});

describe('actionPlace', () => {
	it('keeps an upload in its own thread when the owner writes elsewhere while it runs (2026-12-31)', () => {
		expect(actionPlace({ workThread: WORK, workStartedAt: at('13:14:56'), actingSince: at('13:15:36'), ownerWroteAt: at('13:15:39') })).toEqual(WORK);
	});

	it('keeps to the work when it started after the owner wrote, or when it is not known since when the agent acts', () => {
		expect(actionPlace({ workThread: WORK, workStartedAt: at('13:20:00'), actingSince: at('13:21:00'), ownerWroteAt: at('13:15:39') })).toEqual(WORK);
		expect(actionPlace({ workThread: WORK, workStartedAt: at('13:14:56'), ownerWroteAt: at('13:15:39') })).toEqual(WORK);
		expect(actionPlace({ workThread: WORK })).toEqual(WORK);
	});

	it('does not decide when the agent began acting after the owner wrote, or the work has no thread', () => {
		expect(actionPlace({ workThread: WORK, workStartedAt: at('09:00:00'), actingSince: at('13:16:30'), ownerWroteAt: at('13:15:39') })).toBeNull();
		expect(actionPlace({ workThread: null, workStartedAt: 1 })).toBeNull();
	});
});
