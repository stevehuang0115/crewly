import { CREWLY_CHANNEL_CONSTANTS } from '../../constants.js';
import { recentRooms } from './recent-rooms.js';

describe('recentRooms', () => {
  it('names channels and team rooms, and leaves out rooms that have no page', () => {
    const asked: number[] = [];
    const rooms = recentRooms({
      rooms: (since) => {
        asked.push(since);
        return [
          { id: 'c1', name: '#daily-info', lastMessageAt: 9 },
          { id: 't1', name: '#ce', lastMessageAt: 8 },
          { id: 'a1', name: '#adhoc', lastMessageAt: 7 },
          { id: 'x1', name: '#nobody', lastMessageAt: 6 },
        ];
      },
      isChannel: (id) => id === 'c1',
      teamOf: (id) => (id === 't1' ? 'team-ce' : id === 'a1' ? 'adhoc:C1' : null),
      now: () => 100 * 24 * 60 * 60 * 1000,
    });
    expect(rooms).toEqual([{ id: 'c1', name: 'daily-info', lastMessageAt: 9 }, { id: 't1', name: 'ce', teamId: 'team-ce', lastMessageAt: 8 }]);
    expect(asked).toEqual([(100 - CREWLY_CHANNEL_CONSTANTS.RECENT_ROOMS_DAYS) * 24 * 60 * 60 * 1000]);
  });
});
