import type { RefObject } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useChat } from '../instance';
import { groupMarks, type RailGroup, type RailMark } from '../lib/rail';

export interface RailItem {
  id: string;
  text: string;
  /** A message you sent (dot) or a fork made here or from here (triangle). */
  kind: 'prompt' | 'fork';
}

/** Space above and below the marks (matches .prompt-rail's top and bottom). */
const RAIL_INSET = 14;

/**
 * Marks along the right edge, one per message you sent (dots) and per fork
 * (triangles), placed where they sit in the conversation. Hover shows the
 * message; click jumps to it. Marks too close to tell apart merge into a
 * numbered marker that lists them. The mark for the prompt you're reading is
 * highlighted.
 */
export function PromptRail({ scroller, items, version }: { scroller: RefObject<HTMLDivElement | null>; items: RailItem[]; version: number }) {
  const { store } = useChat();
  const [marks, setMarks] = useState<RailMark[]>([]);
  const [railPx, setRailPx] = useState(0);
  const [active, setActive] = useState<string | undefined>();
  const [hover, setHover] = useState<string | undefined>();
  const [openGroup, setOpenGroup] = useState<string | undefined>();
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const offsetOf = (el: HTMLElement, node: HTMLElement) => node.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;

  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const height = Math.max(1, el.scrollHeight);
    const next: RailMark[] = [];
    for (const p of items) {
      const node = el.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(p.id)}"]`);
      if (node) next.push({ id: p.id, at: Math.min(1, Math.max(0, offsetOf(el, node) / height)), text: p.text, kind: p.kind });
    }
    setMarks((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    setRailPx(Math.max(0, el.clientHeight - 2 * RAIL_INSET));
  }, [scroller, items]);

  const updateActive = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    let current: string | undefined;
    for (const p of items) {
      if (p.kind !== 'prompt') continue;
      const node = el.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(p.id)}"]`);
      if (node && offsetOf(el, node) <= el.scrollTop + el.clientHeight * 0.35) current = p.id;
    }
    setActive(current);
  }, [scroller, items]);

  useLayoutEffect(() => {
    measure();
    updateActive();
  }, [measure, updateActive, version]);

  useEffect(() => {
    const el = scroller.current;
    const inner = el?.firstElementChild;
    if (!el || !inner) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        updateActive();
      });
    };
    const ro = new ResizeObserver(() => measure());
    ro.observe(inner);
    ro.observe(el);
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [scroller, measure, updateActive]);

  useEffect(() => () => clearTimeout(closeTimer.current), []);

  const showGroup = (key: string) => {
    clearTimeout(closeTimer.current);
    setOpenGroup(key);
  };
  // A short delay lets the pointer move from the marker into its list.
  const hideGroup = (key: string) => {
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => setOpenGroup((g) => (g === key ? undefined : g)), 220);
  };
  const jump = (id: string) => {
    setOpenGroup(undefined);
    store.scrollTo(id);
  };

  const hasFork = marks.some((m) => m.kind === 'fork');
  if (marks.length < 2 && !hasFork) return null;
  const groups = groupMarks(marks, railPx);
  const tip = hover ? marks.find((m) => m.id === hover) : undefined;
  const open = openGroup ? groups.find((g) => g.key === openGroup) : undefined;
  return (
    <nav class="prompt-rail" aria-label="Your messages and forks">
      {groups.map((g) => (g.marks.length === 1 ? single(g.marks[0], g) : cluster(g)))}
      {tip && !open ? (
        <div class="prompt-tip" style={{ top: `${tip.at * 100}%` }} role="tooltip">
          {clipText(tip.text, 160)}
        </div>
      ) : null}
      {open ? (
        <div class="rail-list" style={{ top: `${open.at * 100}%` }} role="menu" aria-label={`${open.marks.length} marks here`} onMouseEnter={() => showGroup(open.key)} onMouseLeave={() => hideGroup(open.key)}>
          {open.marks.map((m) => (
            <button key={m.id} type="button" role="menuitem" class={`rail-row${m.id === active ? ' is-active' : ''}`} onClick={() => jump(m.id)}>
              <span class={m.kind === 'fork' ? 'rail-row-fork' : 'rail-row-dot'} aria-hidden="true" />
              <span class="rail-row-text">{clipText(m.text, 120)}</span>
            </button>
          ))}
        </div>
      ) : null}
    </nav>
  );

  function single(m: RailMark, g: RailGroup) {
    const fork = m.kind === 'fork';
    return (
      <button
        key={g.key}
        type="button"
        class={`${fork ? 'prompt-fork' : 'prompt-dot'}${m.id === active ? ' is-active' : ''}`}
        style={{ top: `${m.at * 100}%` }}
        aria-label={fork ? `Go to fork: ${m.text.slice(0, 80)}` : `Go to your message: ${m.text.slice(0, 80)}`}
        onMouseEnter={() => setHover(m.id)}
        onMouseLeave={() => setHover((h) => (h === m.id ? undefined : h))}
        onFocus={() => setHover(m.id)}
        onBlur={() => setHover(undefined)}
        onClick={() => jump(m.id)}
      />
    );
  }

  function cluster(g: RailGroup) {
    const isActive = g.marks.some((m) => m.id === active);
    const forks = g.marks.filter((m) => m.kind === 'fork').length;
    const count = g.marks.length;
    const label = `${count - forks} message${count - forks === 1 ? '' : 's'}${forks ? ` and ${forks} fork${forks === 1 ? '' : 's'}` : ''} here: show the list`;
    return (
      <button
        key={g.key}
        type="button"
        class={`prompt-cluster${isActive ? ' is-active' : ''}${forks ? ' has-fork' : ''}${openGroup === g.key ? ' is-open' : ''}`}
        style={{ top: `${g.at * 100}%` }}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={openGroup === g.key}
        onMouseEnter={() => showGroup(g.key)}
        onMouseLeave={() => hideGroup(g.key)}
        onFocus={() => showGroup(g.key)}
        onBlur={() => hideGroup(g.key)}
        onClick={() => (openGroup === g.key ? setOpenGroup(undefined) : showGroup(g.key))}
      >
        {count > 99 ? '99+' : count}
      </button>
    );
  }
}

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
