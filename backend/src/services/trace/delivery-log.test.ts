/**
 * Tests for the per-delivery log line (CREW-767).
 */

const info = jest.fn();
jest.mock('../core/logger.service.js', () => ({
  LoggerService: { getInstance: () => ({ createComponentLogger: () => ({ info, warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) }) },
}));

import { deliveryMessageId, deliveryRefs, logDelivery } from './delivery-log.js';

const WI = '11111111-2222-3333-4444-555555555555';
const SUB = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

describe('delivery log', () => {
  beforeEach(() => info.mockClear());

  it('counts attempts per recipient and message, under a stable id', () => {
    logDelivery('agent-a', 'secret text', 'pty');
    logDelivery('agent-a', 'secret text', 'in-process');
    logDelivery('agent-b', 'secret text', 'pty');
    expect(info.mock.calls.map((c) => c[1].attempt)).toEqual([1, 2, 1]);
    expect(info.mock.calls.every((c) => c[1].messageId === deliveryMessageId('secret text'))).toBe(true);
    expect(JSON.stringify(info.mock.calls)).not.toContain('secret');
  });

  it('names the WorkItem and event subscription without the text', () => {
    expect(deliveryRefs(`WorkItem ${WI} queued. [EVENT:${SUB}:task:blocked] private body`)).toEqual([
      `workitem:${WI}`,
      `event:${SUB}:task:blocked`,
    ]);
  });

  it('logs nothing for an empty message', () => {
    logDelivery('agent-a', '', 'pty');
    expect(info).not.toHaveBeenCalled();
  });
});
