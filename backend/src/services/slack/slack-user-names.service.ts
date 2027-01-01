/**
 * Slack user display names, by user id.
 *
 * Why it exists: an inbound Slack event carries only the author's user id
 * (`U0123…`), so chat rows recorded from Slack were stored under that id and
 * the Cloud portal could only say "someone in Slack" (2026-12-23,
 * #awesome-videos). This is the one place that turns an id into a name:
 * a small in-memory cache in front of `users.info`, with the people
 * directory (`people.json`) as a second source.
 *
 * Nothing here blocks message handling: `peek` is synchronous, `warm` is
 * fire-and-forget, and `resolveMany` gives up after its timeout. A failed
 * lookup is remembered briefly so a missing scope does not cost one call per
 * message.
 *
 * @module services/slack/slack-user-names.service
 */

import { SLACK_MESSAGE_DISPLAY_CONSTANTS as C } from '../../constants.js';
import { getPeopleDirectory } from '../people/people-directory.service.js';

/** Collaborators (injectable for tests). */
export interface SlackUserNamesDeps {
  /** `users.info` → display name; null / a rejection when Slack does not answer */
  lookup: (userId: string) => Promise<string | null | undefined>;
  /** `users.info` → profile picture URL; optional, null when the user has none */
  picture?: (userId: string) => Promise<string | null | undefined>;
  /** A name already known elsewhere (the people directory) */
  known?: (userId: string) => string | null | undefined;
  /** Clock override for tests */
  now?: () => number;
}

/**
 * Whether a string is a raw Slack user / bot id and not a name.
 *
 * @param value - A sender id or name
 * @returns True for `U0123ABCD`-like values
 */
export function isRawSlackUserId(value: string | null | undefined): boolean {
  return typeof value === 'string' && C.RAW_USER_ID_PATTERN.test(value);
}

/**
 * A usable display name: trimmed, not empty, not the id itself, not an id.
 *
 * @param name - Candidate name
 * @param userId - The user's id
 * @returns The name, or undefined
 */
function usable(name: string | null | undefined, userId: string): string | undefined {
  const n = typeof name === 'string' ? name.trim() : '';
  return n && n !== userId && !isRawSlackUserId(n) ? n : undefined;
}

/** The cache — see module docs. */
export class SlackUserNamesService {
  private readonly names = new Map<string, { name: string; at: number }>();
  private readonly misses = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<string | undefined>>();
  /** Profile pictures; `null` = asked and there is none (or Slack did not say) */
  private readonly pictures = new Map<string, { url: string | null; at: number }>();
  private readonly picturesInFlight = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly deps: SlackUserNamesDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * The name of a user, when it is known without asking Slack.
   *
   * @param userId - Slack user id
   * @returns The display name, or undefined
   */
  peek(userId: string | null | undefined): string | undefined {
    if (!userId) return undefined;
    const hit = this.names.get(userId);
    if (hit && this.now() - hit.at <= C.NAME_CACHE_TTL_MS) return hit.name;
    let known: string | undefined;
    try {
      known = usable(this.deps.known?.(userId), userId);
    } catch {
      known = undefined;
    }
    if (known) this.remember(userId, known);
    return known;
  }

  /**
   * Record a name learnt elsewhere (a thread read, an event that carried it).
   *
   * @param userId - Slack user id
   * @param name - Their display name (ignored when it is empty or an id)
   */
  remember(userId: string | null | undefined, name: string | null | undefined): void {
    if (!userId) return;
    const n = usable(name, userId);
    if (!n) return;
    this.names.delete(userId);
    this.names.set(userId, { name: n, at: this.now() });
    this.misses.delete(userId);
    while (this.names.size > C.NAME_CACHE_MAX) this.names.delete(this.names.keys().next().value as string);
  }

  /**
   * The name of a user, asking Slack when it is not cached. Never rejects.
   *
   * @param userId - Slack user id
   * @returns The display name, or undefined when Slack did not give one
   */
  resolve(userId: string | null | undefined): Promise<string | undefined> {
    if (!userId) return Promise.resolve(undefined);
    const cached = this.peek(userId);
    if (cached) return Promise.resolve(cached);
    const missedAt = this.misses.get(userId);
    if (missedAt !== undefined && this.now() - missedAt <= C.NAME_MISS_TTL_MS) return Promise.resolve(undefined);
    const running = this.inFlight.get(userId);
    if (running) return running;
    const work = (async (): Promise<string | undefined> => {
      try {
        const name = usable(await this.deps.lookup(userId), userId);
        if (name) this.remember(userId, name);
        else this.noteMiss(userId);
        return name;
      } catch {
        this.noteMiss(userId);
        return undefined;
      } finally {
        this.inFlight.delete(userId);
      }
    })();
    this.inFlight.set(userId, work);
    return work;
  }

  /**
   * A user's profile picture, when it is known without asking Slack. When it
   * is not, one lookup is started in the background so it is there on the
   * next read. Never throws and never waits.
   *
   * @param userId - Slack user id
   * @returns An https URL, or undefined
   */
  picture(userId: string | null | undefined): string | undefined {
    if (!userId || !this.deps.picture) return undefined;
    const hit = this.pictures.get(userId);
    const age = hit ? this.now() - hit.at : Infinity;
    if (hit?.url && age <= C.NAME_CACHE_TTL_MS) return hit.url;
    if (hit && !hit.url && age <= C.NAME_MISS_TTL_MS) return undefined;
    if (this.picturesInFlight.has(userId)) return hit?.url ?? undefined;
    this.picturesInFlight.add(userId);
    const keep = (url: string | null): void => {
      this.pictures.delete(userId);
      this.pictures.set(userId, { url, at: this.now() });
      while (this.pictures.size > C.NAME_CACHE_MAX) this.pictures.delete(this.pictures.keys().next().value as string);
    };
    void Promise.resolve()
      .then(() => this.deps.picture?.(userId))
      .then((url) => keep(typeof url === 'string' && /^https:\/\//.test(url) ? url : null))
      .catch(() => keep(null))
      .finally(() => this.picturesInFlight.delete(userId));
    // A stale picture is still the person's picture while the fresh one loads.
    return hit?.url ?? undefined;
  }

  /**
   * Start a lookup without waiting for it, so the name is there next time.
   *
   * @param userId - Slack user id
   */
  warm(userId: string | null | undefined): void {
    void this.resolve(userId);
  }

  /**
   * Look up several users, waiting at most `timeoutMs` in all. Lookups still
   * running at the timeout go on in the background and fill the cache.
   *
   * @param userIds - Slack user ids (duplicates and known ones are skipped)
   * @param timeoutMs - Longest wait
   * @returns Whether anything had to be awaited
   */
  async resolveMany(userIds: readonly string[], timeoutMs: number = C.READ_NAME_TIMEOUT_MS): Promise<boolean> {
    const pending = [...new Set(userIds)].filter((id) => id && !this.peek(id)).slice(0, C.MAX_READ_NAME_LOOKUPS);
    if (pending.length === 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
    });
    try {
      await Promise.race([Promise.all(pending.map((id) => this.resolve(id))).then(() => undefined), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return true;
  }

  /**
   * Whether asking Slack about any of these users could still add a name
   * (not cached, not a recent miss).
   *
   * @param userIds - Slack user ids
   * @returns The ids worth a lookup
   */
  unknown(userIds: readonly string[]): string[] {
    return [...new Set(userIds)].filter((id) => {
      if (!id || this.peek(id)) return false;
      const missedAt = this.misses.get(id);
      return missedAt === undefined || this.now() - missedAt > C.NAME_MISS_TTL_MS;
    });
  }

  private noteMiss(userId: string): void {
    this.misses.delete(userId);
    this.misses.set(userId, this.now());
    while (this.misses.size > C.NAME_CACHE_MAX) this.misses.delete(this.misses.keys().next().value as string);
  }
}

let instance: SlackUserNamesService | null = null;

/**
 * The backend's Slack name cache: `users.info` through the Slack service,
 * with the people directory as a second source.
 *
 * @returns Singleton
 */
export function getSlackUserNames(): SlackUserNamesService {
  instance ??= new SlackUserNamesService({
    lookup: async (userId) => {
      const { getSlackService } = await import('./slack.service.js');
      return (await getSlackService().getUserBasic(userId))?.name ?? null;
    },
    picture: async (userId) => {
      const { getSlackService } = await import('./slack.service.js');
      return (await getSlackService().getUserBasic(userId))?.image ?? null;
    },
    known: (userId) => getPeopleDirectory().get(userId)?.name,
  });
  return instance;
}

/**
 * Replace the singleton (tests).
 *
 * @param service - Instance, or null to reset
 */
export function setSlackUserNamesForTesting(service: SlackUserNamesService | null): void {
  instance = service;
}
