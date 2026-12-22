/**
 * "Done today": what the crew finished since midnight, from the tickets
 * board. Hidden when nothing finished, so an empty day adds no noise.
 *
 * @module components/Today/DoneTodayCard
 */

import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2 } from 'lucide-react';
import { fetchTickets } from '@/services/tickets.service';
import { startOfToday } from '@/components/Dashboard/WaitingOnYouCard';
import { ROUTES } from '@/constants/routes.constants';
import { setVisibleInterval } from '@/utils/visible-interval';
import { doneSince, type DoneItem } from './today.utils';

/** How often the list is refreshed (ms). */
export const DONE_POLL_MS = 60_000;
/** How many are listed before "and N more". */
export const DONE_SHOWN = 6;

/**
 * The card.
 *
 * @returns The component, or null when nothing finished today
 */
export const DoneTodayCard: React.FC = () => {
  const [done, setDone] = useState<DoneItem[]>([]);

  useEffect(() => {
    let alive = true;
    const load = async (): Promise<void> => {
      try {
        const board = await fetchTickets({ column: 'done' });
        if (alive) setDone(doneSince(board.tickets, startOfToday().getTime()));
      } catch {
        // Best-effort: the board page shows the real error.
      }
    };
    void load();
    const timer = setVisibleInterval(() => void load(), DONE_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  if (done.length === 0) return null;
  return (
    <section aria-labelledby="done-today-title" data-testid="done-today">
      <div className="mb-3 flex items-baseline justify-between md:px-4">
        <h2 id="done-today-title" className="text-[15px] font-extrabold text-text">
          Done today <span className="font-normal text-text-2">· {done.length}</span>
        </h2>
        <Link to={ROUTES.tickets} className="text-[13px] font-bold text-primary-text hover:text-text">
          Open the board
        </Link>
      </div>
      <ul className="cw-glass divide-y divide-border-soft rounded-2xl border border-border-soft">
        {done.slice(0, DONE_SHOWN).map((d) => (
          <li key={d.id} className="flex items-center gap-3 px-4 py-2.5 text-[14px] text-text">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-success" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{d.title}</span>
            <time className="shrink-0 text-[12px] tabular-nums text-text-2" dateTime={new Date(d.at).toISOString()}>
              {new Date(d.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </time>
          </li>
        ))}
        {done.length > DONE_SHOWN && <li className="px-4 py-2 text-[13px] text-text-2">and {done.length - DONE_SHOWN} more</li>}
      </ul>
    </section>
  );
};

export default DoneTodayCard;
