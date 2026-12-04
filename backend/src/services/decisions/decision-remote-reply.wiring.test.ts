/** Wiring of cross-machine card replies: who is the owner, who is told, what is listened to. */
import { EventEmitter } from 'events';

const slack = Object.assign(new EventEmitter(), {
  getConfig: jest.fn((): { allowedUserIds?: string[] } | null => null),
  getOwnerUserId: jest.fn((): string | null => null),
  getBotToken: jest.fn(() => 'xoxb-bot'),
});
const sync = Object.assign(new EventEmitter(), { isStarted: () => true, sendToPeerQueueId: jest.fn(async () => undefined) });
const machines = new Map([['mini', 'q-mini'], ['laptop', 'q-laptop']]);

jest.mock('../slack/slack.service.js', () => ({ ...jest.requireActual('../slack/slack.service.js'), getSlackService: () => slack }));
jest.mock('../cloud/cloud-sync.service.js', () => ({ CloudSyncService: { getInstance: () => sync } }));
jest.mock('../colleague/colleague.wiring.js', () => ({ accountInstances: async () => machines }));

import { DECISION_REMOTE_REPLY_CONSTANTS as C } from '../../constants.js';
import { attachRemoteDecisionReplies, isDecisionOwner } from './decision.wiring.js';
import { DecisionRemoteReplyService } from './decision-remote-reply.service.js';
import type { DecisionService } from './decision.service.js';

describe('isDecisionOwner', () => {
  it('is nobody when nothing is configured', () => {
    expect(isDecisionOwner('U0ANY')).toBe(false);
  });

  it('is the installer, or the allow-list only when no installer is known', () => {
    slack.getOwnerUserId.mockReturnValue('U0OWNER');
    expect([isDecisionOwner('U0OWNER'), isDecisionOwner('U0ANY'), isDecisionOwner('')]).toEqual([true, false, false]);
    slack.getConfig.mockReturnValue({ allowedUserIds: ['U0LISTED'] });
    expect([isDecisionOwner('U0LISTED'), isDecisionOwner('U0OWNER')]).toEqual([false, true]);
    slack.getOwnerUserId.mockReturnValue(null);
    expect(isDecisionOwner('U0LISTED')).toBe(true);
  });
});

describe('attachRemoteDecisionReplies', () => {
  it('forwards Slack messages, takes only its own relay type, and detaches', async () => {
    const forward = jest.spyOn(DecisionRemoteReplyService.prototype, 'forward').mockResolvedValue([]);
    const receive = jest.spyOn(DecisionRemoteReplyService.prototype, 'receive').mockResolvedValue(null);
    const detach = await attachRemoteDecisionReplies({} as DecisionService);
    slack.emit('message', { ts: '1.1' });
    sync.emit('message', { type: 'colleague_message', payload: 1 });
    sync.emit('message', { type: C.MESSAGE_TYPE, payload: 2 });
    expect(forward).toHaveBeenCalledWith({ ts: '1.1' });
    expect(receive.mock.calls).toEqual([[2]]);
    detach();
    expect(slack.listenerCount('message') + sync.listenerCount('message')).toBe(0);
    forward.mockRestore();
    receive.mockRestore();
  });
});
