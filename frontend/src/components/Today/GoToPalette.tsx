/**
 * "Go to…" (⌘K / Ctrl+K): type where you want to be. A page is found
 * under its menu name, and under the names it had before or has in
 * Crewly Cloud ("dashboard" finds Today, "quota" finds Usage), so nobody
 * has to learn where things moved.
 *
 * @module components/Today/GoToPalette
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { CornerDownLeft, PenLine, Search } from 'lucide-react';
import { ROUTES } from '@/constants/routes.constants';
import { FOCUS_ASK_EVENT } from './AskBox';
import { findPlaces, matchedOldName } from './today.utils';
import { isImeKey } from '@crewly/chat-ui';

/** Fired to open the palette (the sidebar button). */
export const OPEN_GO_TO_EVENT = 'crewly:open-go-to';

/** Open the palette from anywhere. */
export function openGoTo(): void {
  window.dispatchEvent(new Event(OPEN_GO_TO_EVENT));
}

/** One row of the list. */
interface Row {
  key: string;
  label: string;
  hint?: string;
  icon: React.ComponentType<{ className?: string }>;
  run: () => void;
}

/**
 * The palette (mounted once, in the app layout).
 *
 * @returns The component, or null while closed
 */
export const GoToPalette: React.FC = () => {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    const onOpen = (): void => setOpen(true);
    window.addEventListener('keydown', onKey);
    window.addEventListener(OPEN_GO_TO_EVENT, onOpen);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener(OPEN_GO_TO_EVENT, onOpen);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setAt(0);
    input.current?.focus();
  }, [open]);

  const rows = useMemo<Row[]>(() => {
    const close = (): void => setOpen(false);
    const q = query.trim().toLowerCase();
    const ask: Row = {
      key: 'ask',
      label: 'Hand over a task',
      hint: 'Tell your orchestrator what you need',
      icon: PenLine,
      run: () => {
        close();
        if (pathname !== ROUTES.dashboard) navigate(ROUTES.dashboard);
        // After the page is there.
        window.setTimeout(() => window.dispatchEvent(new Event(FOCUS_ASK_EVENT)), 60);
      },
    };
    const places: Row[] = findPlaces(query).map((p) => {
      const old = matchedOldName(p, query);
      return {
        key: p.href,
        label: p.name,
        hint: old ? `you may know it as “${old}”` : p.hint,
        icon: p.icon,
        run: () => {
          close();
          navigate(p.href);
        },
      };
    });
    const showAsk = !q || 'hand over a task ask new'.includes(q);
    return showAsk ? [ask, ...places] : places;
  }, [query, navigate, pathname]);

  if (!open) return null;
  const current = Math.min(at, Math.max(rows.length - 1, 0));

  return (
    <div
      className="fixed inset-0 z-[80] flex items-start justify-center bg-black/30 px-4 pt-[14vh] backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="Go to"
      data-testid="go-to"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div className="cw-glass-strong w-full max-w-[560px] overflow-hidden rounded-2xl border border-border-soft shadow-2xl">
        <div className="flex items-center gap-2.5 border-b border-border-soft px-4">
          <Search className="h-4 w-4 shrink-0 text-text-2" aria-hidden />
          <input
            ref={input}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setAt(0);
            }}
            onKeyDown={(e) => {
              if (isImeKey(e)) return;
              if (e.key === 'Escape') setOpen(false);
              else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setAt(Math.min(current + 1, rows.length - 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setAt(Math.max(current - 1, 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                rows[current]?.run();
              }
            }}
            placeholder="Where to? Try “board”, “quota”, or an old page name"
            aria-label="Where to?"
            className="h-12 flex-1 bg-transparent text-[15px] text-text outline-none placeholder:text-text-3"
          />
          <kbd className="rounded border border-border-soft px-1.5 text-[11px] text-text-2">esc</kbd>
        </div>
        <ul className="max-h-[50vh] overflow-y-auto p-1.5" role="listbox" aria-label="Places">
          {rows.length === 0 && <li className="px-3 py-6 text-center text-[13px] text-text-2">Nothing by that name. Try another word.</li>}
          {rows.map((r, i) => (
            <li key={r.key} role="option" aria-selected={i === current}>
              <button
                type="button"
                onMouseEnter={() => setAt(i)}
                onClick={r.run}
                data-testid={`go-to-${r.key}`}
                className={`flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left ${i === current ? 'bg-primary-soft' : ''}`}
              >
                <r.icon className="h-4 w-4 shrink-0 text-text-2" />
                <span className="text-[14px] font-bold text-text">{r.label}</span>
                {r.hint && <span className="min-w-0 flex-1 truncate text-[12.5px] text-text-2">{r.hint}</span>}
                {i === current && <CornerDownLeft className="ml-auto h-3.5 w-3.5 shrink-0 text-text-2" aria-hidden />}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
};

export default GoToPalette;
