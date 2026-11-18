import { describe, expect, it } from 'vitest';
import { splitCommand } from '../../src/webview/chat/lib/commands';

describe('slash commands in your messages', () => {
  it('shows the command once, as a chip, whether its name has the slash or not', () => {
    expect(splitCommand({ text: '/compact', command: 'compact' })).toEqual({ command: '/compact', text: '' });
    expect(splitCommand({ text: '/compact', command: '/compact' })).toEqual({ command: '/compact', text: '' });
    expect(splitCommand({ text: '/compact keep the test notes', command: 'compact' })).toEqual({ command: '/compact', text: 'keep the test notes' });
  });
  it('keeps text that only starts like the command', () => {
    expect(splitCommand({ text: '/compactor run', command: 'compact' })).toEqual({ command: '/compact', text: '/compactor run' });
  });
  it('leaves plain messages alone', () => {
    expect(splitCommand({ text: 'hello' })).toEqual({ text: 'hello' });
  });
});
