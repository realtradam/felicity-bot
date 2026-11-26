import { escapeMarkdown } from 'discord.js';
import type { AutoMode } from './store.js';

/** Every user- or client-facing string of the board bridge (A2, A4, A6, A7). */

/** Q4: names published by Minah are untrusted — one line, Markdown-escaped. */
export function label(value: string): string {
  return escapeMarkdown(value.replace(/[\r\n]+/g, ' '));
}

/** Free-text details from Minah: kept as written, on one line. */
export function detailText(value: string): string {
  return value.replace(/[\r\n]+/g, ' ');
}

/** Q4: inside a backtick code span, drop backticks and do not escape. */
export function code(value: string): string {
  return value.replace(/`/g, '');
}

export const BOARDS_USAGE =
  'Usage: `!minah board attach <board id> [count]`, `!minah board detach`, `!minah board status`, `!minah board auto all|notify|none`.';

export const MINAH_HELP = [
  '### !minah board (owner only)',
  '!minah board attach <board id> [count] · mirror a Minah message board here (count = recent posts to copy, 0-50)',
  '!minah board detach · stop mirroring',
  "!minah board status · show the attached board and Minah's state",
  '!minah board auto all|notify|none · which automatic board posts appear here (default notify)',
  "Every message here goes to the board; commands and AI chat don't run in an attached channel.",
].join('\n');

/** The `!help` block added after `!dispatch`. */
export const HELP_SECTION = [
  '### !minah',
  '!minah board help · Minah message boards (owner only)',
].join('\n');

export const BOARDS_DISABLED =
  'Minah boards are disabled on this deployment (AGENT_API_ENABLED or MINAH_BOARDS_TOKEN_SHA256 is not set).';

export const NOT_ATTACHED_SHORT = 'No Minah board is attached here.';
export const NOT_ATTACHED = `${NOT_ATTACHED_SHORT} Use \`!minah board attach <board id>\`.`;

/** A2.1 failures, in check order. */
export const ATTACH_BAD_CHANNEL =
  'Boards can be attached to text channels and threads only.';
export const ATTACH_MISSING_PERMISSIONS =
  'I need View Channel, Read Message History and Send Messages here (Send Messages in Threads for threads).';
export const attachAlreadyAttached = (boardName: string, clientName: string) =>
  `This channel is already attached to board **${label(boardName)}** (${label(clientName)}). Use \`!minah board detach\` first.`;
export const attachNoBoard = (ref: string) =>
  `No Minah has published a board with id \`${code(ref)}\`. Copy the id from the board's tab in Minah; that Minah needs the Discord bridge enabled and must have connected at least once.`;
export const attachAmbiguous = (
  ref: string,
  candidates: {
    qualified: string;
    boardName: string;
    teamName: string;
    clientName: string;
  }[],
) =>
  [
    `\`${code(ref)}\` matches several boards; use one of:`,
    ...candidates
      .slice(0, 10)
      .map(
        (candidate) =>
          `\`${candidate.qualified}\` — ${label(candidate.boardName)} (team ${label(candidate.teamName)}, ${label(candidate.clientName)})`,
      ),
  ].join('\n');
export const attachBoardTaken = (boardName: string, url: string) =>
  `Board **${label(boardName)}** is already attached to ${url}. Detach it there first.`;
export const attachPending = (
  boardName: string,
  teamName: string,
  clientName: string,
  offline: boolean,
) =>
  `Attaching Minah board **${label(boardName)}** (team ${label(teamName)}, ${label(clientName)})…` +
  (offline
    ? ' That Minah is offline; the board activates when it reconnects.'
    : '');

/** A2.2 / A2.4. */
export const detachDone = (boardName: string) =>
  `-# Detached from Minah board **${label(boardName)}**. Board posts are no longer mirrored here.`;
export const autoDone = (mode: AutoMode) => `-# Automatic posts: ${mode}.`;

/** A2.3. */
export const statusText = (input: {
  boardName: string;
  teamName: string;
  clientName: string;
  status: 'pending' | 'active';
  online: boolean;
  lastPollAt: number | null;
  autoMode: AutoMode;
  waiting: number;
}) =>
  [
    `Minah board **${label(input.boardName)}** · team ${label(input.teamName)} · ${label(input.clientName)} · ${input.status}`,
    `Minah ${
      input.online
        ? 'online'
        : input.lastPollAt === null
          ? 'never connected'
          : `offline, last seen <t:${Math.floor(input.lastPollAt / 1000)}:R>`
    } · automatic posts: ${input.autoMode} · ${input.waiting} message(s) waiting for Minah`,
  ].join('\n');

/** A4.2 link lifecycle replies. */
export const confirmed = (input: {
  boardName: string;
  teamName: string;
  clientName: string;
  autoMode: AutoMode;
}) =>
  `Attached Minah board **${label(input.boardName)}** (team ${label(input.teamName)}, ${label(input.clientName)}). Owner messages here are posted to the board; board posts appear here. Automatic posts: ${input.autoMode}.`;
export const rejectedMissing = (boardId: string, clientName: string) =>
  `No board \`${code(boardId)}\` exists in ${label(clientName)} anymore.`;
export const rejectedError = (clientName: string, detail: string) =>
  `${label(clientName)} couldn't attach the board: ${detailText(detail)}`;
export const detachedByBoardDelete =
  '-# Detached: the board was deleted in Minah.';
export const detachedByTeamDelete =
  "-# Detached: the board's team was deleted in Minah.";
export const detachedByMinah = (detail?: string) =>
  `-# Detached from Minah.${detail ? ` ${detailText(detail)}` : ''}`;

/** A4.3 results and A7 pruning. */
export const notPostedMissing =
  '-# Not posted: the Minah board no longer exists.';
export const notPostedOther = (detail?: string) =>
  `-# Not posted: ${detail ? detailText(detail) : 'Minah could not post this message'}.`;
export const attachTimedOut = (clientName: string) =>
  `-# Attach timed out: ${label(clientName)} did not respond within 7 days.`;
export const detachedClientGone = (clientName: string) =>
  `-# Detached: ${label(clientName)} has not connected for 30 days.`;
