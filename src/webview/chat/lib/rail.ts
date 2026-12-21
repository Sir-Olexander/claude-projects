/** A mark on the chat's scroll rail. */
export interface RailMark {
  id: string;
  /** Position in the conversation, 0 (top) to 1 (bottom). */
  at: number;
  text: string;
  kind: 'prompt' | 'fork';
}

/** Marks shown as one: a single dot or triangle, or a numbered marker for several. */
export interface RailGroup {
  key: string;
  /** Where the marker sits, 0 to 1. */
  at: number;
  marks: RailMark[];
}

/** Marks closer than this (in pixels) merge: markers end up at least this far apart. */
export const MIN_GAP_PX = 14;
/** Most pixels one group spans, so a crowded stretch splits into several markers. */
export const MAX_SPAN_PX = 48;

/**
 * Merges marks that would crowd each other on a rail `railPx` tall. A mark
 * joins the current group when it is within MIN_GAP_PX of the previous mark
 * and within MAX_SPAN_PX of the group's first; a group of one stays where its
 * mark is, a bigger one sits at its middle. Neighbouring markers are then at
 * least MIN_GAP_PX apart (MAX_SPAN_PX / 2 is larger).
 */
export function groupMarks(marks: readonly RailMark[], railPx: number): RailGroup[] {
  const sorted = [...marks].sort((a, b) => a.at - b.at);
  if (railPx <= 0) return sorted.map((m) => ({ key: m.id, at: m.at, marks: [m] }));
  const groups: RailGroup[] = [];
  let start = -Infinity;
  let prev = -Infinity;
  for (const m of sorted) {
    const px = m.at * railPx;
    const cur = groups[groups.length - 1];
    if (cur && px - prev < MIN_GAP_PX && px - start < MAX_SPAN_PX) cur.marks.push(m);
    else {
      groups.push({ key: m.id, at: m.at, marks: [m] });
      start = px;
    }
    prev = px;
  }
  for (const g of groups) {
    if (g.marks.length > 1) g.at = (g.marks[0].at + g.marks[g.marks.length - 1].at) / 2;
  }
  return groups;
}
