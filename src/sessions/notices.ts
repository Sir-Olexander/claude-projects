import type { ChatItem, SystemItem } from '../shared/protocol';
import type { ChatBuilder } from './chatBuilder';

/**
 * A notice the chat adds itself (model or effort changed, forked), which
 * Claude doesn't write to the transcript. Kept per session so it shows again,
 * in the same place, when the session is reopened.
 */
export interface StoredNotice {
  id: string;
  level: SystemItem['level'];
  text: string;
  tag?: SystemItem['tag'];
  /** The message it came after (undefined: before any message). */
  after?: string;
  /** When it was added (epoch ms): places it when `after` isn't there any more. */
  at: number;
}

/** Where notices live (global state in VS Code, a Map in tests). */
export interface NoticeStore {
  load(sessionId: string): StoredNotice[];
  save(sessionId: string, notices: StoredNotice[]): void;
}

/** Most notices kept per session (the oldest go first). */
export const MAX_NOTICES = 200;

/** Items whose ids are the same live and when read back from the transcript. */
function isStable(item: ChatItem, kept: ReadonlySet<string>): boolean {
  if (kept.has(item.id)) return true;
  if (item.kind !== 'user' && item.kind !== 'text' && item.kind !== 'thinking' && item.kind !== 'tool') return false;
  return !(item as { parentToolUseId?: string }).parentToolUseId && !(item.kind === 'user' && item.queued);
}

/** The message a notice added now comes after. */
export function anchorFor(items: readonly ChatItem[], kept: ReadonlySet<string>): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) if (isStable(items[i], kept)) return items[i].id;
  return undefined;
}

/** Index to insert at after `index`: past the item's subagent rows, its turn's end and notices already put there. */
function after(items: readonly ChatItem[], index: number, kept: ReadonlySet<string>): number {
  let i = index;
  while (i < items.length) {
    const it = items[i];
    if (kept.has(it.id) || it.kind === 'turn-end' || (it as { parentToolUseId?: string }).parentToolUseId) i++;
    else break;
  }
  return i;
}

/** Puts kept notices back into a conversation read from its transcript. */
export function placeNotices(builder: ChatBuilder, notices: readonly StoredNotice[]): void {
  const kept = new Set(notices.map((n) => n.id));
  for (const n of notices) {
    if (builder.get(n.id)) continue;
    const item: SystemItem = { kind: 'system', id: n.id, level: n.level, text: n.text, tag: n.tag, timestamp: n.at };
    const items = builder.items;
    let index: number;
    const anchor = n.after !== undefined ? builder.indexOf(n.after) : -1;
    if (n.after === undefined) index = after(items, 0, kept);
    else if (anchor >= 0) index = after(items, anchor + 1, kept);
    else {
      const later = items.findIndex((it) => typeof (it as { timestamp?: number }).timestamp === 'number' && (it as { timestamp: number }).timestamp > n.at);
      index = later >= 0 ? later : items.length;
    }
    builder.insertAt(index, item);
  }
}
