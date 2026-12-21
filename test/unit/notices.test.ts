import { describe, expect, it } from 'vitest';
import { ChatBuilder } from '../../src/sessions/chatBuilder';
import { anchorFor, placeNotices, type StoredNotice } from '../../src/sessions/notices';

function conversation(): ChatBuilder {
  const b = new ChatBuilder();
  b.addUser({ role: 'user', content: 'First' }, { uuid: 'u1', timestamp: 1000 });
  b.addAssistant({ id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Reply one' }] }, null, 0, 'a1');
  b.addTurnEnd({ id: 't1', isError: false });
  b.addUser({ role: 'user', content: 'Second' }, { uuid: 'u2', timestamp: 3000 });
  b.addAssistant({ id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Reply two' }] }, null, 0, 'a2');
  return b;
}

const ids = (b: ChatBuilder) => b.items.map((i) => i.id);
const notice = (id: string, after: string | undefined, at = 2000): StoredNotice => ({ id, level: 'info', text: id, tag: 'model', after, at });

describe('notices kept with a session', () => {
  it('go back after the message they followed, past its turn end, in the order they were added', () => {
    const b = conversation();
    placeNotices(b, [notice('effort', 'm1:0'), notice('model', 'm1:0')]);
    expect(ids(b)).toEqual(['u1', 'm1:0', 't1', 'effort', 'model', 'u2', 'm2:0']);
  });

  it('go to the top when added before any message', () => {
    const b = conversation();
    placeNotices(b, [notice('model', undefined, 500)]);
    expect(ids(b)[0]).toBe('model');
  });

  it('fall back to their time when the message is gone', () => {
    const b = conversation();
    placeNotices(b, [notice('lost', 'gone', 2000), notice('late', 'gone', 9000)]);
    expect(ids(b)).toEqual(['u1', 'm1:0', 't1', 'lost', 'u2', 'm2:0', 'late']);
  });

  it('are not added twice', () => {
    const b = conversation();
    placeNotices(b, [notice('model', 'm2:0')]);
    placeNotices(b, [notice('model', 'm2:0')]);
    expect(ids(b).filter((i) => i === 'model')).toHaveLength(1);
  });

  it('anchor to the last message, not to a turn end or a subagent row', () => {
    const b = conversation();
    b.addTurnEnd({ isError: false });
    expect(anchorFor(b.items, new Set())).toBe('m2:0');
    b.addSystem('info', 'Effort set to High', 'model', 'n1');
    expect(anchorFor(b.items, new Set(['n1']))).toBe('n1');
  });
});
