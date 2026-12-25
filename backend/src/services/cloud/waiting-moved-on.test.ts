import { TICKET_CONSTANTS } from '../../constants.js';
import { lastSpokenIn, movedOnFrom, type MovedOnTicket } from './waiting-moved-on.js';

const at = (h: number): string => new Date(Date.UTC(2026, 11, 24, h)).toISOString();
const ticket = (over: Partial<MovedOnTicket> = {}): MovedOnTicket => ({
  createdAt: at(1),
  submittedAt: at(5),
  origin: { author: 'OWNER', threadRef: 'slack:C1:1.1' },
  reply: { at: at(5) },
  ...over,
});
const said = (h: number, author = 'OWNER') => ({ at: at(h), author, text: 'x' }) as NonNullable<MovedOnTicket['discussion']>[number];
const past = (t: MovedOnTicket, ...others: MovedOnTicket[]): boolean => movedOnFrom(t, lastSpokenIn([t, ...others]));

describe('movedOnFrom', () => {
  it('the owner went on talking after the work came back: not waiting any more, also when the agent answered since (TKT-553)', () => {
    expect(past(ticket({ discussion: [said(6)], reply: { at: at(7) } }))).toBe(true);
  });
  it('not looked at yet: nothing said since', () => {
    expect(past(ticket())).toBe(false);
    expect(past(ticket({ discussion: [said(3)] }))).toBe(false);
  });
  it('a new ask in the same conversation counts, one elsewhere does not', () => {
    expect(past(ticket(), ticket({ createdAt: at(8), submittedAt: undefined, reply: null }))).toBe(true);
    expect(past(ticket(), ticket({ createdAt: at(8), origin: { author: 'OWNER', threadRef: 'slack:C1:2.2' } }))).toBe(false);
  });
  it('work that was only answered is measured from the answer', () => {
    expect(past(ticket({ submittedAt: undefined, discussion: [said(4)] }))).toBe(false);
    expect(past(ticket({ submittedAt: undefined, discussion: [said(6)] }))).toBe(true);
  });
  it('someone else, or Crewly\'s own note, is not the owner going on', () => {
    expect(past(ticket({ discussion: [said(6, 'COLLEAGUE'), said(6, TICKET_CONSTANTS.REVIEW.AUTO_ACCEPT_NOTE_AUTHOR)] }))).toBe(false);
  });
  it('nothing is assumed without a conversation or a time', () => {
    expect(past(ticket({ origin: null, discussion: [said(6)] }))).toBe(false);
    expect(past(ticket({ submittedAt: undefined, reply: null, discussion: [said(6)] }))).toBe(false);
  });
});
