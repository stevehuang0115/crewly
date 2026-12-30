/**
 * Tests for due times stated with a timezone (CREW-2067). Expected values are
 * UTC instants, so they hold on a machine in any zone.
 */
import { namedZone, statedClock } from './due-zone.js';
import { parseDue } from './open-item-extractor.js';

/** Monday 09:00 Eastern, winter. */
const WINTER = new Date('2026-12-28T14:00:00Z');
/** Monday 09:00 Eastern, summer. */
const SUMMER = new Date('2026-07-06T13:00:00Z');

const due = (s: string, now: Date): string => parseDue(s, now).due.toISOString();

describe('parseDue with a timezone', () => {
  it('the reported promise: 6 pm Eastern, not 9 pm', () => {
    expect(due('口播稿：按真实结果写逐字稿，明天（周二）晚上 6 点（美东）前给你看。', WINTER)).toBe('2026-12-29T23:00:00.000Z');
  });

  it.each([
    ['明天晚上 6 点（美东）前给你', '2026-12-29T23:00:00.000Z', '2026-07-07T22:00:00.000Z'],
    ['I will send it tomorrow by 6pm ET', '2026-12-29T23:00:00.000Z', '2026-07-07T22:00:00.000Z'],
    ['I will send it tomorrow at 18:00 EST', '2026-12-29T23:00:00.000Z', '2026-07-07T22:00:00.000Z'],
    ['I will send it tomorrow at 6:00 p.m. EDT', '2026-12-29T23:00:00.000Z', '2026-07-07T22:00:00.000Z'],
    ['明天下午六点半美西时间发你', '2026-12-30T02:30:00.000Z', '2026-07-08T01:30:00.000Z'],
    ['I will send it tomorrow by 6pm PT', '2026-12-30T02:00:00.000Z', '2026-07-08T01:00:00.000Z'],
  ])('%s: winter and summer', (s, winter, summer) => {
    expect(due(s, WINTER)).toBe(winter);
    expect(due(s, SUMMER)).toBe(summer);
  });

  it.each([
    ['明天晚上 6:00（美东）前给你', '2026-12-29T23:00:00.000Z'],
    ['明天晚上 6：30（美东）前给你', '2026-12-29T23:30:00.000Z'],
    ['明天下午 3:30 ET 给你', '2026-12-29T20:30:00.000Z'],
    ['明天下午 12 点半（美东）给你', '2026-12-29T17:30:00.000Z'],
    ['明天凌晨 12 点（美东）给你', '2026-12-29T05:00:00.000Z'],
    ['I will send it by Tuesday 6pm Eastern', '2026-12-29T23:00:00.000Z'],
    ['I will send it by Tuesday 6pm Pacific', '2026-12-30T02:00:00.000Z'],
    ['明天晚上 1 点（美东）给你', '2026-12-30T06:00:00.000Z'],
    ['明天晚上美东时间 6 点给你', '2026-12-29T23:00:00.000Z'],
    ['I will send it tonight at 6:00 ET', '2026-12-28T23:00:00.000Z'],
    ['I will send it tomorrow afternoon at 3:30 ET', '2026-12-29T20:30:00.000Z'],
    ['I will send it tomorrow afternoon at 1:00 ET', '2026-12-29T18:00:00.000Z'],
    ['I will send it this afternoon at 2:00 ET', '2026-12-28T19:00:00.000Z'],
    ['I will send it tomorrow afternoon at 12:30 ET', '2026-12-29T17:30:00.000Z'],
    ['今晚 1 点（美东）给你', '2026-12-29T06:00:00.000Z'],
  ])('%s', (s, expected) => {
    expect(due(s, WINTER)).toBe(expected);
  });

  it('“today” stays today when said late in the evening', () => {
    // 22:00 Eastern on the 28th.
    expect(due('今晚 11 点（美东）给你', new Date('2026-12-29T03:00:00Z'))).toBe('2026-12-29T04:00:00.000Z');
  });

  it('a part of day without a clock time is that hour in the zone', () => {
    expect(due('明天晚上（美东）给你', WINTER)).toBe('2026-12-30T02:00:00.000Z');
  });

  it('a clock time alone is today, or tomorrow once it has passed', () => {
    expect(due('6pm ET 前发你', WINTER)).toBe('2026-12-28T23:00:00.000Z');
    expect(due('8am ET 前发你', WINTER)).toBe('2026-12-29T13:00:00.000Z');
  });

  it('the day is the zone’s day, not the machine’s', () => {
    // 2026-12-29 02:00Z is still Monday the 28th on both US coasts.
    expect(due('明天 6pm PT 给你', new Date('2026-12-29T02:00:00Z'))).toBe('2026-12-30T02:00:00.000Z');
  });

  it('a duration stays relative to now', () => {
    expect(due('2 小时后发你（美东）', WINTER)).toBe('2026-12-28T16:00:00.000Z');
  });

  it('without a zone the reading is unchanged: part of day, machine local', () => {
    const local = parseDue('明天晚上 6 点前给你', WINTER).due;
    expect([local.getDate(), local.getHours()]).toEqual([new Date(WINTER).getDate() + 1, 21]);
  });
});

describe('namedZone / statedClock', () => {
  it('ignores lookalikes', () => {
    expect(namedZone('see Smith et al.')).toBeNull();
    expect(namedZone('PT-BR copy')).toBeNull();
    expect(namedZone('the Eastern region report')).toBeNull();
    expect(namedZone('6pm Eastern European copy')).toBeNull();
    expect(statedClock('早一点给你')).toBeNull();
    expect(statedClock('2 小时')).toBeNull();
  });

  it('reads Chinese parts of day', () => {
    expect(statedClock('下午一点')).toEqual({ hour: 13, minute: 0 });
    expect(statedClock('晚上 12 点')).toEqual({ hour: 24, minute: 0 });
    expect(statedClock('中午 12 点')).toEqual({ hour: 12, minute: 0 });
    expect(statedClock('晚上 1 点')).toEqual({ hour: 25, minute: 0 });
  });
});
