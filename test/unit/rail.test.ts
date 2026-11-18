import { describe, expect, it } from 'vitest';
import { MIN_GAP_PX, groupMarks, type RailMark } from '../../src/webview/chat/lib/rail';

const mark = (id: string, px: number, railPx: number, kind: RailMark['kind'] = 'prompt'): RailMark => ({ id, at: px / railPx, text: id, kind });

describe('scroll rail marks', () => {
  it('keeps marks that are far enough apart as single marks, where they are', () => {
    const g = groupMarks([mark('a', 10, 500), mark('b', 40, 500), mark('c', 200, 500, 'fork')], 500);
    expect(g.map((x) => x.marks.map((m) => m.id))).toEqual([['a'], ['b'], ['c']]);
    expect(g[2].at).toBeCloseTo(200 / 500);
  });

  it('merges marks that would overlap into one marker at their middle', () => {
    const g = groupMarks([mark('a', 100, 500), mark('b', 104, 500), mark('fork', 108, 500, 'fork'), mark('c', 300, 500)], 500);
    expect(g.map((x) => x.marks.map((m) => m.id))).toEqual([['a', 'b', 'fork'], ['c']]);
    expect(g[0].at * 500).toBeCloseTo(104);
  });

  it('never puts two markers closer than the minimum gap, however long the session', () => {
    const rail = 400;
    // 600 messages, unevenly spread, as in a very long session.
    const marks = Array.from({ length: 600 }, (_, i) => mark(`m${i}`, rail * Math.pow(i / 600, 1.7), rail));
    const groups = groupMarks(marks, rail);
    expect(groups.flatMap((x) => x.marks)).toHaveLength(600);
    for (let i = 1; i < groups.length; i++) expect((groups[i].at - groups[i - 1].at) * rail).toBeGreaterThanOrEqual(MIN_GAP_PX - 1e-9);
    // A crowded stretch still splits into several markers instead of one.
    expect(groups.length).toBeGreaterThan(5);
  });
});
