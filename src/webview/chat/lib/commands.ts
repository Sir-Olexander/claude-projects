import type { UserItem } from '../../../shared/protocol';

/**
 * A slash command shows as a chip followed by its arguments. The text holds the
 * whole command line ("/compact focus on tests") and `command` its name, with or
 * without the slash, so the name is taken off the text once.
 */
export function splitCommand(item: Pick<UserItem, 'text' | 'command'>): { command?: string; text: string } {
  const text = item.text.trim();
  if (!item.command) return { text: item.text };
  const parts = item.command.trim().split(/\s+/);
  const name = parts[0].replace(/^\//, '');
  if (!name) return { text: item.text };
  const m = new RegExp(`^/?${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`).exec(text);
  const rest = m ? text.slice(m[0].length).trim() : text;
  return { command: `/${name}`, text: rest || parts.slice(1).join(' ') };
}
