/**
 * The rooms people talked in lately, for the portal's "Recent" list: Crewly
 * channels and the teams' own rooms together, newest message first.
 *
 * @module services/channels/recent-rooms
 */

import { CREWLY_CHANNEL_CONSTANTS } from '../../constants.js';
import { getChatV2Service } from '../chat-v2/chat-v2.singleton.js';
import { getSlackTeamChannelService } from '../slack/slack-team-channel.service.js';
import { getCrewlyChannelService } from './crewly-channel.service.js';
import type { RecentRoom } from '../../controllers/channels/channels.routes.js';

/** Where the rooms and what they belong to come from (tests pass their own). */
export interface RecentRoomsDeps {
  rooms: (since: number, limit: number) => Array<{ id: string; name: string; lastMessageAt: number }>;
  /** The team whose room this is, when it is one team's own */
  teamOf: (roomId: string) => string | null;
  /** Whether it is a Crewly channel */
  isChannel: (roomId: string) => boolean;
  now: () => number;
}

const live: RecentRoomsDeps = {
  rooms: (since, limit) => getChatV2Service().listRecentRooms(since, limit),
  teamOf: (id) => getSlackTeamChannelService()?.findByChatChannelId(id)?.teamId ?? null,
  isChannel: (id) => getCrewlyChannelService()?.isChannel(id) ?? false,
  now: () => Date.now(),
};

/**
 * The rooms people talked in lately.
 *
 * @param deps - Sources
 * @returns Rooms the portal can open, newest first
 */
export function recentRooms(deps: RecentRoomsDeps = live): RecentRoom[] {
  const { RECENT_ROOMS_DAYS, RECENT_ROOMS_MAX } = CREWLY_CHANNEL_CONSTANTS;
  const out: RecentRoom[] = [];
  // Asked for more than shown: rooms that are neither a channel nor a team's (an ad-hoc huddle) have no page.
  for (const r of deps.rooms(deps.now() - RECENT_ROOMS_DAYS * 24 * 60 * 60 * 1000, RECENT_ROOMS_MAX * 2)) {
    const name = r.name.replace(/^#/, '');
    if (deps.isChannel(r.id)) out.push({ id: r.id, name, lastMessageAt: r.lastMessageAt });
    else {
      const teamId = deps.teamOf(r.id);
      if (teamId && !teamId.includes(':')) out.push({ id: r.id, name, teamId, lastMessageAt: r.lastMessageAt });
    }
    if (out.length >= RECENT_ROOMS_MAX) break;
  }
  return out;
}
