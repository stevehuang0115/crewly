/**
 * Today page helpers: the greeting, what finished today, and the places
 * "Go to" (⌘K) can find, including under the names they had before.
 *
 * @module components/Today/today.utils
 */

import { NAV_GROUPS, type NavItem } from '@/components/Layout/nav-items';
import type { TicketListItem } from '@/types/ticket.types';

/** One finished piece of work. */
export interface DoneItem {
  id: string;
  title: string;
  /** When it finished (ms). */
  at: number;
}

/**
 * The greeting for an hour of the day.
 *
 * @param hour - 0–23
 * @returns "Good morning" / "Good afternoon" / "Good evening"
 */
export function greetingOf(hour: number): string {
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

/**
 * Tickets that finished since the start of today, newest first.
 *
 * @param tickets - Tickets in the Done column
 * @param since - Start of today (ms)
 * @returns What finished today
 */
export function doneSince(tickets: TicketListItem[], since: number): DoneItem[] {
  return tickets
    .map((t) => ({ id: String(t.id), title: t.title, at: Date.parse(t.completedAt ?? '') }))
    .filter((d) => Number.isFinite(d.at) && d.at >= since)
    .sort((a, b) => b.at - a.at);
}

/** A place "Go to" can open. */
export interface Place {
  name: string;
  href: string;
  hint?: string;
  icon: NavItem['icon'];
  /** Other names people know it by (lower case): old labels, Cloud's words. */
  was: string[];
}

/** Names a page had before, or has in Crewly Cloud, by its path. */
const ALSO_KNOWN_AS: Readonly<Record<string, string[]>> = {
  '/': ['dashboard', 'home', 'overview'],
  '/team-chat': ['talk', 'messages', 'agents', 'orchestrator'],
  '/tickets': ['work', 'board', 'kanban', 'tasks', 'requests', 'runs'],
  '/teams': ['crews', 'goals', 'missions'],
  '/wiki': ['knowledge', 'docs', 'notes'],
  '/triggers': ['automation', 'schedules', 'check-ins', 'cron', 'triggers'],
  '/browser': ['live', 'desktop', 'takeover'],
  '/marketplace': ['skills', 'plugins', 'workflows', 'templates'],
  '/connections': ['slack', 'integrations', 'whatsapp', 'google'],
  '/usage': ['limits', 'quota', 'spend', 'tokens', 'cost'],
  '/settings': ['runtimes', 'keys', 'accounts', 'devices', 'machines'],
};

/** Every page in the menu, as a place to go. */
export const PLACES: Place[] = NAV_GROUPS.flatMap((g) => g.items).map((i) => ({
  name: i.name,
  href: i.href,
  hint: i.hint,
  icon: i.icon,
  was: ALSO_KNOWN_AS[i.href] ?? [],
}));

/**
 * The other name of a place that the search matched, if its own name did not.
 *
 * @param place - The place
 * @param query - What was typed
 * @returns The matched other name, or null
 */
export function matchedOldName(place: Place, query: string): string | null {
  const q = query.trim().toLowerCase();
  if (!q || place.name.toLowerCase().includes(q)) return null;
  return place.was.find((w) => w.includes(q)) ?? null;
}

/**
 * Places matching what was typed (everything when nothing was).
 *
 * @param query - What was typed
 * @returns Matching places, in menu order
 */
export function findPlaces(query: string): Place[] {
  const q = query.trim().toLowerCase();
  if (!q) return PLACES;
  return PLACES.filter((p) => p.name.toLowerCase().includes(q) || (p.hint ?? '').toLowerCase().includes(q) || p.was.some((w) => w.includes(q)));
}
