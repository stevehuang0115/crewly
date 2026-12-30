import { decisionWaits, reviewCandidates, type ReviewCandidate } from './waiting-on-owner.js';

const at = (h: number): string => new Date(Date.UTC(2026, 11, 24, h)).toISOString();
const ticket = (over: Partial<ReviewCandidate> = {}): ReviewCandidate =>
  ({
    ticketNumber: 1,
    requiresConfirmation: true,
    status: 'waiting_confirmation',
    createdAt: at(1),
    submittedAt: at(5),
    origin: { author: 'OWNER', threadRef: 'slack:C1:1.1' },
    ...over,
  }) as ReviewCandidate;

describe('reviewCandidates', () => {
  it('keeps work that asks for the owner\'s OK and was not looked past', () => {
    const t = ticket();
    expect(reviewCandidates([t])).toEqual([t]);
  });
  it('leaves out what asks for no confirmation, has no ticket number, or is closed', () => {
    const all = [
      ticket({ requiresConfirmation: false }),
      ticket({ ticketNumber: undefined }),
      ticket({ status: 'done' }),
      ticket({ status: 'cancelled' }),
    ];
    expect(reviewCandidates(all)).toEqual([]);
  });
  it('leaves out work already past its review that only a follow-up item holds open', () => {
    // The owner's "looks good" on a ticket with an open item moves it here, not to done.
    expect(reviewCandidates([ticket({ status: 'awaiting_followup' })])).toEqual([]);
  });
  it('leaves out work the owner went on talking past, also when a closed ticket of the conversation says so', () => {
    const waiting = ticket();
    const next = ticket({ ticketNumber: 2, status: 'done', createdAt: at(6), submittedAt: at(7) });
    expect(reviewCandidates([waiting, next])).toEqual([]);
    const elsewhere = ticket({ ticketNumber: 3, status: 'done', createdAt: at(6), origin: { author: 'OWNER', threadRef: 'slack:C1:9.9' } });
    expect(reviewCandidates([waiting, elsewhere])).toEqual([waiting]);
  });
});

describe('decisionWaits', () => {
  it('only an open card waits: a parked one was put off, the rest are settled', () => {
    expect(decisionWaits({ status: 'open' })).toBe(true);
    for (const status of ['parked', 'resolved', 'defaulted', 'cancelled', 'expired', 'skipped'] as const) expect(decisionWaits({ status })).toBe(false);
  });
});
