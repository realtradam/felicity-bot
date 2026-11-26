import type { AutoMode } from './store.js';

export type MinahCommand =
  | { action: 'help' }
  | { action: 'attach'; ref: string; count: number }
  | { action: 'detach' }
  | { action: 'status' }
  | { action: 'auto'; mode: AutoMode }
  | { action: 'usage' };

export const MAX_ATTACH_COUNT = 50;

const MODES: AutoMode[] = ['all', 'notify', 'none'];

/**
 * A2: `!minah` commands (case-insensitive, parsed from the trimmed content). Anything else
 * starting with `!minah` is `usage`; a non-integer count is `usage` as well.
 */
export function parseMinahCommand(content: string): MinahCommand | undefined {
  const text = content.trim();
  const match = /^!minah(?=\s|$)([\s\S]*)$/i.exec(text);
  if (!match) return undefined;
  const tokens = match[1]!.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return { action: 'help' };
  const first = tokens[0]!.toLowerCase();
  if (first === 'help')
    return tokens.length === 1 ? { action: 'help' } : { action: 'usage' };
  if (first !== 'board') return { action: 'usage' };
  const sub = tokens[1]?.toLowerCase();
  const rest = tokens.slice(2);
  if (sub === undefined) return { action: 'help' };
  if (sub === 'help')
    return rest.length ? { action: 'usage' } : { action: 'help' };
  if (sub === 'status')
    return rest.length ? { action: 'usage' } : { action: 'status' };
  if (sub === 'detach')
    return rest.length ? { action: 'usage' } : { action: 'detach' };
  if (sub === 'auto') {
    const mode = rest[0]?.toLowerCase();
    if (rest.length !== 1 || !mode || !MODES.includes(mode as AutoMode))
      return { action: 'usage' };
    return { action: 'auto', mode: mode as AutoMode };
  }
  if (sub === 'attach') {
    const [ref, countArg, ...extra] = rest;
    if (!ref || extra.length) return { action: 'usage' };
    if (countArg !== undefined && !/^[+-]?\d{1,15}$/.test(countArg))
      return { action: 'usage' };
    const count = countArg === undefined ? 0 : Number(countArg);
    return {
      action: 'attach',
      ref,
      count: Math.min(Math.max(count, 0), MAX_ATTACH_COUNT),
    };
  }
  return { action: 'usage' };
}
