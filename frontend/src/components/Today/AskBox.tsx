/**
 * "Hand over a task": one box on Today. What is typed goes to the
 * orchestrator, which decides who does it; the reply arrives in Chat.
 *
 * @module components/Today/AskBox
 */

import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUp, Check } from 'lucide-react';
import { chatService } from '@/services/chat.service';
import { ROUTES } from '@/constants/routes.constants';
import { isImeKey } from '@crewly/chat-ui';

/** Fired to put the cursor in the box (from "Go to"). */
export const FOCUS_ASK_EVENT = 'crewly:focus-ask';

/**
 * The box.
 *
 * @returns The component
 */
export const AskBox: React.FC = () => {
  const [text, setText] = useState('');
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const focus = (): void => box.current?.focus();
    window.addEventListener(FOCUS_ASK_EVENT, focus);
    return () => window.removeEventListener(FOCUS_ASK_EVENT, focus);
  }, []);

  const send = async (): Promise<void> => {
    const content = text.trim();
    if (!content || state === 'sending') return;
    setState('sending');
    try {
      await chatService.sendMessage({ content });
      setText('');
      setState('sent');
    } catch {
      // The text stays in the box, so nothing typed is lost.
      setState('failed');
    }
  };

  return (
    <section aria-label="Hand over a task" data-testid="ask-box">
      <div className="cw-glass-strong flex items-end gap-2 rounded-2xl border border-border-soft p-2 pl-4 shadow-sm focus-within:border-primary">
        <textarea
          ref={box}
          value={text}
          rows={2}
          onChange={(e) => {
            setText(e.target.value);
            if (state !== 'sending') setState('idle');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !isImeKey(e)) {
              e.preventDefault();
              void send();
            }
          }}
          placeholder="What do you need done? Say it the way you would to a colleague."
          aria-label="What do you need done?"
          className="min-h-[52px] flex-1 resize-none bg-transparent py-2 text-[15px] text-text outline-none placeholder:text-text-3"
        />
        <button
          type="button"
          onClick={() => void send()}
          disabled={!text.trim() || state === 'sending'}
          aria-label="Hand it over"
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary text-on-primary transition-opacity disabled:opacity-40"
        >
          <ArrowUp className="h-5 w-5" aria-hidden />
        </button>
      </div>
      <p className="mt-2 min-h-[18px] px-1 text-[12.5px] text-text-2" role="status" data-testid="ask-status">
        {state === 'sent' ? (
          <>
            <Check className="mr-1 inline h-3.5 w-3.5 text-success" aria-hidden />
            Handed to your orchestrator. It will pick who does it.{' '}
            <Link to={ROUTES.chat} className="font-bold text-primary-text hover:text-text">
              See the conversation
            </Link>
          </>
        ) : state === 'failed' ? (
          <span className="text-danger">That did not go through. Your text is still here; try again.</span>
        ) : state === 'sending' ? (
          'Sending…'
        ) : (
          'Your orchestrator picks the right agent and comes back to you. Enter sends, Shift+Enter starts a new line.'
        )}
      </p>
    </section>
  );
};

export default AskBox;
