import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { SideThreadView } from '../../../shared/protocol';
import { useChat } from '../instance';
import { Markdown } from './Markdown';
import { IconButton, Icon } from './ui';

/**
 * Side questions (/btw): ask Claude about the conversation without adding the
 * question or the answer to it. Claude answers from what it already knows,
 * without tools; earlier side questions go along for follow-ups.
 */
export function SidePanel({ side }: { side: SideThreadView }) {
  const { send } = useChat();
  const [draft, setDraft] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const pending = side.entries.some((e) => e.pending);

  useEffect(() => {
    input.current?.focus();
  }, []);

  // Follow the newest question and answer.
  useLayoutEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [side.entries]);

  // The box grows with what you type, up to a few lines.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [draft]);

  const ask = () => {
    const q = draft.trim();
    if (!q || pending) return;
    send({ type: 'side-question', question: q });
    setDraft('');
  };

  return (
    <aside
      class="side-panel"
      aria-label="Side question"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          // Closes the panel instead of interrupting Claude.
          e.preventDefault();
          e.stopPropagation();
          send({ type: 'side-open', open: false });
        }
      }}
    >
      <div class="side-head">
        <Icon name="comment-discussion" />
        <span class="side-title">Side question</span>
        <span class="side-spacer" />
        <IconButton icon="trash" title="Clear side questions" disabled={!side.entries.length} onClick={() => send({ type: 'side-clear' })} />
        <IconButton icon="close" title="Close (Esc)" onClick={() => send({ type: 'side-open', open: false })} />
      </div>
      <div class="side-list" ref={list}>
        {side.entries.length === 0 ? (
          <div class="side-empty">Ask Claude about this conversation without adding to it. Claude answers from what it already knows, without running tools or reading files.</div>
        ) : (
          side.entries.map((e) => (
            <div key={e.id} class="side-entry">
              <div class="side-q">{e.question}</div>
              {e.pending ? (
                <div class="side-pending">
                  Thinking<span class="dots" aria-hidden="true" />
                </div>
              ) : e.error ? (
                <div class="side-error">
                  <Icon name="error" /> {e.error}
                </div>
              ) : (
                <>
                  <Markdown text={e.answer ?? ''} class="side-answer" />
                  {e.notice ? <div class="side-notice">{e.notice}</div> : null}
                </>
              )}
            </div>
          ))
        )}
      </div>
      <div class="side-compose">
        <textarea
          ref={input}
          rows={1}
          value={draft}
          placeholder="Ask a side question"
          aria-label="Ask a side question"
          onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
              e.preventDefault();
              ask();
            }
          }}
        />
        <button type="button" class="side-send" title={pending ? 'Claude is answering…' : 'Ask (Enter)'} aria-label="Ask" disabled={!draft.trim() || pending} onClick={ask}>
          <Icon name="arrow-up" />
        </button>
      </div>
    </aside>
  );
}
