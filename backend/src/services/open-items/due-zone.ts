/**
 * Due times stated with a timezone ("明天晚上 6 点（美东）前", "by 6pm ET").
 *
 * `parseDue` reads times in the machine's local zone and names hours only by
 * part of day. When the sentence names a US zone, the day and the clock time
 * are read on that zone's calendar and converted to the real instant.
 *
 * @module services/open-items/due-zone
 */

import { zonedParts, zonedTimeToUtc } from '../bundle/bundle-time.js';
import { durationMs, numeralValue } from './open-item-extractor.js';

/** A time of day. `hour` may be 24 (midnight at the end of the day). */
export interface ClockTime {
  hour: number;
  minute: number;
}

/**
 * The zones a sentence can name. EST/EDT and PST/PDT are read as "Eastern" and
 * "Pacific": writers mix them up, so the date decides daylight saving. The
 * abbreviations count only in capitals ("et al." and "pt." do not).
 */
const ZONES: ReadonlyArray<{ tz: string; pattern: RegExp }> = [
  { tz: 'America/New_York', pattern: /美东|(?:美国)?东部时间|\b[Ee]astern [Tt]ime\b|(?<![A-Za-z-])E[SD]?T(?![A-Za-z-])/u },
  { tz: 'America/Los_Angeles', pattern: /美西|(?:美国)?(?:西部|太平洋)时间|\b[Pp]acific [Tt]ime\b|(?<![A-Za-z-])P[SD]?T(?![A-Za-z-])/u },
];

/** The sentence names the day itself, so a clock time already past does not move it. */
const NAMES_A_DAY = /[今明后]天|明早|[今明]晚|[周]|星期|礼拜|\d\s*月\s*\d|\d[-/.]\d{1,2}|today|tonight|tomorrow|week|(?:mon|tues|wednes|thurs|fri|satur|sun)day|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d/iu;

/**
 * The IANA zone a sentence names; the first one mentioned wins.
 *
 * @param s - Sentence
 * @returns Zone, or null when it names none
 */
export function namedZone(s: string): string | null {
  const hits = ZONES.map(({ tz, pattern }) => ({ tz, at: s.search(pattern) })).filter((h) => h.at >= 0);
  return hits.sort((a, b) => a.at - b.at)[0]?.tz ?? null;
}

/**
 * The first clock time in a sentence: "18:00", "6pm", "6:30 p.m.", "6 点",
 * "晚上六点半".
 *
 * @param s - Sentence
 * @returns The time, or null when none is stated
 */
export function statedClock(s: string): ClockTime | null {
  const t = s.toLowerCase();
  const en = /(?<![\d:：])(\d{1,2})(?:[:：](\d{2})(?:\s*([ap])\.?m\b\.?)?|\s*([ap])\.?m\b\.?)/.exec(t);
  // "一点" alone means "a little": it is one o'clock only after a part of day.
  const zh = /(?:(凌晨|早上|上午|中午|下午|傍晚|晚上|今晚|明晚|明早|晚)\s*)?(\d{1,2}|[零一二两三四五六七八九十]{1,3})\s*[点點时時](?:\s*(半)|\s*(\d{1,2})\s*分?)?/u.exec(t);
  const useZh = zh && !(zh[2] === '一' && !zh[1]) && (!en || zh.index < en.index);
  let hour: number;
  let minute: number;
  if (useZh) {
    const part = zh[1] ?? '';
    hour = numeralValue(zh[2]) ?? NaN;
    minute = zh[3] ? 30 : Number(zh[4] ?? 0);
    if (/下午|傍晚|晚/.test(part) && hour <= 12) hour += 12;
    else if (part === '中午' && hour < 11) hour += 12;
  } else if (en) {
    hour = Number(en[1]);
    minute = Number(en[2] ?? 0);
    const half = en[3] ?? en[4];
    if (half === 'p' && hour < 12) hour += 12;
    if (half === 'a' && hour === 12) hour = 0;
  } else return null;
  return hour <= 24 && minute < 60 ? { hour, minute } : null;
}

/**
 * The due time of a sentence that names a timezone.
 *
 * @param s - Sentence
 * @param now - When it was said
 * @param localDue - Reads the day and part of day from the sentence against a
 *   wall clock; returns null when the sentence names no time it understands
 * @returns The instant, or null when the sentence names no zone, states a
 *   duration ("2 小时"), or names no time
 *
 * @example
 * // said 2026-12-28 09:00 Eastern
 * zonedDue('明天晚上 6 点（美东）前给你', now, localDue) // 2026-12-29T23:00:00Z
 */
export function zonedDue(s: string, now: Date, localDue: (wallNow: Date) => Date | null): Date | null {
  const tz = namedZone(s);
  if (!tz || durationMs(s) !== null) return null;
  // A Date whose local fields are the zone's wall time, for the day arithmetic.
  const p = zonedParts(now, tz);
  const wallNow = new Date(p.year, p.month - 1, p.day, p.hour, p.minute);
  const clock = statedClock(s);
  let due = localDue(wallNow);
  if (clock) {
    const dayNamed = NAMES_A_DAY.test(s);
    due = new Date((dayNamed && due ? due : wallNow).getTime());
    due.setHours(clock.hour, clock.minute, 0, 0);
    if (!dayNamed && due.getTime() <= wallNow.getTime()) due.setDate(due.getDate() + 1);
  }
  if (!due) return null;
  return zonedTimeToUtc(
    { year: due.getFullYear(), month: due.getMonth() + 1, day: due.getDate(), hour: due.getHours(), minute: due.getMinutes() },
    tz,
  );
}
