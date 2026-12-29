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

/** A time of day. `hour` from 24 up is that night, after the named day ends. */
export interface ClockTime {
  hour: number;
  minute: number;
}

/** "Eastern" / "Pacific" alone name a zone only right after a clock time. */
const AFTER_CLOCK = String.raw`(?<=(?:\d\s*[ap]\.?m\.?|\d[:：]\d{2}|[点點时時]半?)\s*)`;

/** The written-out English form: after a clock time, or followed by "time". */
const english = (name: string): string =>
  String.raw`${AFTER_CLOCK}${name}\b(?!\s+[Ee]urope)|\b${name} (?:(?:[Ss]tandard|[Dd]aylight) )?[Tt]ime\b`;

/**
 * The zones a sentence can name. EST/EDT and PST/PDT are read as "Eastern" and
 * "Pacific": writers mix them up, so the date decides daylight saving. The
 * abbreviations count only in capitals ("et al." and "pt." do not).
 */
const ZONES: ReadonlyArray<{ tz: string; pattern: RegExp }> = [
  { tz: 'America/New_York', pattern: new RegExp(String.raw`美东|(?:美国)?东部时间|${english('[Ee]astern')}|(?<![A-Za-z-])E[SD]?T(?![A-Za-z-])`, 'u') },
  { tz: 'America/Los_Angeles', pattern: new RegExp(String.raw`美西|(?:美国)?(?:西部|太平洋)时间|${english('[Pp]acific')}|(?<![A-Za-z-])P[SD]?T(?![A-Za-z-])`, 'u') },
];

/** A Chinese part of day just before a time; a zone name may sit between. */
const PART_BEFORE = String.raw`(?:(凌晨|早上|上午|中午|下午|傍晚|晚上|晚间|今晚|明晚|明早|晚)(?:\s*[（(]?(?:美东|美西)(?:时间)?[）)]?)?\s*)?`;

/** "6 点", "六点半", "3 点 30 分". */
const ZH_CLOCK = new RegExp(String.raw`${PART_BEFORE}(\d{1,2}|[零一二两三四五六七八九十]{1,3})\s*[点點时時](?:\s*(半)|\s*(\d{1,2})\s*分?)?`, 'u');

/** "18:00", "6:30 p.m.", "6pm". */
const DIGIT_CLOCK = new RegExp(String.raw`${PART_BEFORE}(?<![\d:：])(\d{1,2})(?:[:：](\d{2})(?:\s*([ap])\.?m\b\.?)?|\s*([ap])\.?m\b\.?)`, 'u');

/** The day is today, whatever hour the part of day alone would be read as. */
const NAMES_TODAY = /今天|今晚|\btoday\b|\btonight\b/iu;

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
 * The hour on a 24-hour clock, given the part of day said with it.
 *
 * @param hour - Hour as written, without am/pm
 * @param part - Chinese part of day (also for "afternoon"), "pm" for tonight/evening, or ''
 * @returns Hour; 24 and up means after the named day ends ("晚上 1 点" → 25)
 */
function hourInPartOfDay(hour: number, part: string): number {
  if (part === '凌晨') return hour === 12 ? 0 : hour;
  if (part === '中午') return hour < 11 ? hour + 12 : hour;
  if (part === '下午' || part === '傍晚') return hour < 12 ? hour + 12 : hour;
  if (part.includes('晚') || part === 'pm') {
    if (hour === 12) return 24;
    if (hour >= 1 && hour <= 4) return hour + 24;
    return hour < 12 ? hour + 12 : hour;
  }
  return hour;
}

/**
 * The first clock time in a sentence: "18:00", "6pm", "晚上 6:30", "6 点",
 * "晚上六点半". An explicit am/pm wins over any part of day.
 *
 * @param s - Sentence
 * @returns The time, or null when none is stated
 */
export function statedClock(s: string): ClockTime | null {
  const t = s.toLowerCase();
  const digits = DIGIT_CLOCK.exec(t);
  const zh = ZH_CLOCK.exec(t);
  // "一点" alone means "a little": it is one o'clock only after a part of day.
  const useZh = zh && !(zh[2] === '一' && !zh[1]) && (!digits || zh.index < digits.index);
  // An English cue reads like its Chinese part of day: afternoon never crosses midnight.
  const englishCue = /\bafternoon\b/.test(t) ? '下午' : /\b(?:tonight|evening)\b/.test(t) ? 'pm' : '';
  let hour: number;
  let minute: number;
  if (useZh) {
    minute = zh[3] ? 30 : Number(zh[4] ?? 0);
    hour = hourInPartOfDay(numeralValue(zh[2]) ?? NaN, zh[1] ?? englishCue);
  } else if (digits) {
    hour = Number(digits[2]);
    minute = Number(digits[3] ?? 0);
    const half = digits[4] ?? digits[5];
    if (half === 'p' && hour < 12) hour += 12;
    if (half === 'a' && hour === 12) hour = 0;
    if (!half) hour = hourInPartOfDay(hour, digits[1] ?? englishCue);
  } else return null;
  return hour < 29 && minute < 60 ? { hour, minute } : null;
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
    due = new Date((dayNamed && due && !NAMES_TODAY.test(s) ? due : wallNow).getTime());
    due.setHours(clock.hour, clock.minute, 0, 0);
    if (!dayNamed) {
      // With no day named, take the next time the clock shows it.
      const wait = due.getTime() - wallNow.getTime();
      if (wait <= 0) due.setDate(due.getDate() + 1);
      else if (wait > 24 * 3600_000) due.setDate(due.getDate() - 1);
    }
  }
  if (!due) return null;
  return zonedTimeToUtc(
    { year: due.getFullYear(), month: due.getMonth() + 1, day: due.getDate(), hour: due.getHours(), minute: due.getMinutes() },
    tz,
  );
}
