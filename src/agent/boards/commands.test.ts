import { describe, expect, it } from 'vitest';
import { parseMinahCommand } from './commands.js';
import { parseBoardRef, qualifiedRef } from './refs.js';
import * as text from './text.js';

const BOARD = 'n_0123456789ab';
const TEAM = 't_0123456789abcdef';

describe('A2 command parsing', () => {
  it('accepts the help forms', () => {
    for (const input of [
      '!minah',
      '!minah help',
      '!minah board',
      '!minah board help',
    ])
      expect(parseMinahCommand(input)).toEqual({ action: 'help' });
    expect(parseMinahCommand('  !MINAH Board Help  ')).toEqual({
      action: 'help',
    });
  });

  it('parses attach with an optional clamped count', () => {
    expect(parseMinahCommand(`!minah board attach ${BOARD}`)).toEqual({
      action: 'attach',
      ref: BOARD,
      count: 0,
    });
    expect(parseMinahCommand(`!minah board attach ${BOARD} 12`)).toEqual({
      action: 'attach',
      ref: BOARD,
      count: 12,
    });
    expect(parseMinahCommand(`!minah board attach ${BOARD} 999`)).toEqual({
      action: 'attach',
      ref: BOARD,
      count: 50,
    });
    expect(parseMinahCommand(`!minah board attach ${BOARD} -1`)).toEqual({
      action: 'attach',
      ref: BOARD,
      count: 0,
    });
  });

  it('replies usage for a bad count, missing ref or extra arguments', () => {
    for (const input of [
      `!minah board attach ${BOARD} many`,
      '!minah board attach',
      `!minah board attach ${BOARD} 3 extra`,
      '!minah board detach now',
      '!minah board status now',
      '!minah board auto',
      '!minah board auto sometimes',
      '!minah board auto all extra',
      '!minah nonsense',
      '!minah help me',
    ])
      expect(parseMinahCommand(input)).toEqual({ action: 'usage' });
  });

  it('parses the remaining subcommands', () => {
    expect(parseMinahCommand('!minah board detach')).toEqual({
      action: 'detach',
    });
    expect(parseMinahCommand('!minah board status')).toEqual({
      action: 'status',
    });
    for (const mode of ['all', 'notify', 'none'] as const)
      expect(
        parseMinahCommand(`!minah board auto ${mode.toUpperCase()}`),
      ).toEqual({ action: 'auto', mode });
  });

  it('ignores anything that is not a !minah command', () => {
    for (const input of ['!minahx', 'hello', '!dispatch open 1e79', ''])
      expect(parseMinahCommand(input)).toBeUndefined();
  });
});

describe('A2.5 board refs', () => {
  it('accepts the three forms, case-insensitively and with backticks', () => {
    expect(parseBoardRef(BOARD)).toEqual({ ref: BOARD, boardId: BOARD });
    expect(parseBoardRef(`\`${BOARD.toUpperCase()}\``)).toEqual({
      ref: BOARD,
      boardId: BOARD,
    });
    expect(parseBoardRef(`${TEAM}/${BOARD}`)).toEqual({
      ref: `${TEAM}/${BOARD}`,
      boardId: BOARD,
      teamId: TEAM,
    });
    expect(parseBoardRef(`i_ab12/${TEAM}/${BOARD}`)).toEqual({
      ref: `i_ab12/${TEAM}/${BOARD}`,
      boardId: BOARD,
      teamId: TEAM,
      clientId: 'i_ab12',
    });
  });

  it('rejects anything else (no prefixes, exact shapes only)', () => {
    for (const input of [
      'n_0123456789a',
      'n_0123456789abc',
      'n_0123456789AG',
      'x0123456789ab',
      `${TEAM}/n_0123456789abc`,
      `t_0123456789abcd/n_0123456789ab`,
      `i_ab12/${TEAM}`,
      'hello',
      '',
    ])
      expect(parseBoardRef(input)).toBeUndefined();
  });

  it('builds the disambiguated form used in the ambiguous reply', () => {
    expect(
      qualifiedRef({
        clientId: 'i_ab12',
        teamId: TEAM,
        boardId: BOARD,
      }),
    ).toBe(`i_ab12/${TEAM}/${BOARD}`);
  });
});

describe('A2.6 / A4 texts', () => {
  it('has the exact help and usage wording', () => {
    expect(text.MINAH_HELP).toBe(
      [
        '### !minah board (owner only)',
        '!minah board attach <board id> [count] · mirror a Minah message board here (count = recent posts to copy, 0-50)',
        '!minah board detach · stop mirroring',
        "!minah board status · show the attached board and Minah's state",
        '!minah board auto all|notify|none · which automatic board posts appear here (default notify)',
        "Every message here goes to the board; commands and AI chat don't run in an attached channel.",
      ].join('\n'),
    );
    expect(text.BOARDS_USAGE).toBe(
      'Usage: `!minah board attach <board id> [count]`, `!minah board detach`, `!minah board status`, `!minah board auto all|notify|none`.',
    );
    expect(text.BOARDS_DISABLED).toBe(
      'Minah boards are disabled on this deployment (AGENT_API_ENABLED or MINAH_BOARDS_TOKEN_SHA256 is not set).',
    );
  });

  it('escapes Minah-published names and keeps ids inside code spans unescaped', () => {
    expect(text.attachAlreadyAttached('a_b', 'c*d')).toBe(
      'This channel is already attached to board **a\\_b** (c\\*d). Use `!minah board detach` first.',
    );
    expect(text.attachNoBoard('n_`x`')).toBe(
      "No Minah has published a board with id `n_x`. Copy the id from the board's tab in Minah; that Minah needs the Discord bridge enabled and must have connected at least once.",
    );
    expect(
      text.attachAmbiguous('n_x', [
        {
          qualified: `i_ab12/${TEAM}/${BOARD}`,
          boardName: 'Board_one',
          teamName: 'Team',
          clientName: 'Manager',
        },
      ]),
    ).toBe(
      `\`n_x\` matches several boards; use one of:\n\`i_ab12/${TEAM}/${BOARD}\` — Board\\_one (team Team, Manager)`,
    );
    expect(text.rejectedMissing('n_0123456789ab', 'Man_ager')).toBe(
      'No board `n_0123456789ab` exists in Man\\_ager anymore.',
    );
    expect(text.notPostedOther()).toBe(
      '-# Not posted: Minah could not post this message.',
    );
    expect(text.notPostedOther('boom')).toBe('-# Not posted: boom.');
    expect(
      text.statusText({
        boardName: 'Gameplay',
        teamName: 'Game',
        clientName: 'Manager',
        status: 'active',
        online: false,
        lastPollAt: 1_700_000_000_000,
        autoMode: 'notify',
        waiting: 3,
      }),
    ).toBe(
      'Minah board **Gameplay** · team Game · Manager · active\nMinah offline, last seen <t:1700000000:R> · automatic posts: notify · 3 message(s) waiting for Minah',
    );
    expect(
      text.statusText({
        boardName: 'Gameplay',
        teamName: 'Game',
        clientName: 'Manager',
        status: 'pending',
        online: false,
        lastPollAt: null,
        autoMode: 'all',
        waiting: 0,
      }),
    ).toContain('Minah never connected');
    expect(
      text.statusText({
        boardName: 'Gameplay',
        teamName: 'Game',
        clientName: 'Manager',
        status: 'active',
        online: true,
        lastPollAt: 1_700_000_000_000,
        autoMode: 'none',
        waiting: 1,
      }),
    ).toBe(
      'Minah board **Gameplay** · team Game · Manager · active\nMinah online · automatic posts: none · 1 message(s) waiting for Minah',
    );
  });
});
