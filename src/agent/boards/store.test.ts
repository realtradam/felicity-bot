import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentStore } from '../store.js';
import { BoardStore } from './store.js';
import type { BoardLinkRecord } from './store.js';

const dirs: string[] = [];
const stores: AgentStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'felicity-boards-'));
  dirs.push(dir);
  return join(dir, 'agent.sqlite');
}

function open(filename: string): { store: AgentStore; boards: BoardStore } {
  const store = new AgentStore(filename);
  stores.push(store);
  return { store, boards: new BoardStore(store.handle) };
}

const AUTHOR = {
  id: '121809694691033089',
  username: 'owner',
  displayName: 'Owner',
  isOwner: true,
};

function link(overrides: Partial<BoardLinkRecord> = {}): BoardLinkRecord {
  return {
    linkId: 'l_0123456789abcdef',
    clientId: 'i_ab12',
    teamId: 't_0123456789abcdef',
    boardId: 'n_0123456789ab',
    teamName: 'Game',
    boardName: 'Gameplay',
    guildId: '100000000000000001',
    channelId: '200000000000000001',
    guildName: 'Notifs',
    channelName: 'boards',
    status: 'pending',
    autoMode: 'notify',
    attachedBy: AUTHOR,
    sourceMessageId: '300000000000000001',
    pendingReplyId: null,
    count: 0,
    lastSeq: 0,
    closeReason: null,
    createdAt: 10,
    activatedAt: null,
    closedAt: null,
    ...overrides,
  };
}

describe('A7 schema 2 migration', () => {
  it('creates v2 on a fresh database', () => {
    const { store, boards } = open(':memory:');
    expect(
      store.handle.pragma('user_version', { simple: true }) as number,
    ).toBe(2);
    expect(boards.clients()).toEqual([]);
    expect(() => boards.ensureClient('i_ab12', 'i_ab12', 5)).not.toThrow();
  });

  it('upgrades a v1 database and keeps its rows', () => {
    const file = tempFile();
    const first = new AgentStore(file);
    first.createChat({
      threadId: '900000000000000001',
      guildId: '100000000000000001',
      parentChannelId: '200000000000000001',
      conversationId: 'conv-1',
      title: 'Title',
      model: 'm',
      cwd: '/x',
      headerMessageId: null,
      openCursor: 1,
      createdAt: 10,
    });
    first.close();
    const raw = new Database(file);
    raw.exec(`
      DROP TABLE board_clients; DROP TABLE board_directory; DROP TABLE board_links;
      DROP TABLE board_events; DROP TABLE board_posts; DROP TABLE board_message_map;
      DROP TABLE board_notices; DROP TABLE board_files;
      PRAGMA user_version = 1;
    `);
    raw.close();
    const { store, boards } = open(file);
    expect(
      store.handle.pragma('user_version', { simple: true }) as number,
    ).toBe(2);
    expect(store.chat('900000000000000001')).toMatchObject({
      conversationId: 'conv-1',
      status: 'open',
    });
    expect(boards.link('l_0123456789abcdef')).toBeUndefined();
  });

  it('re-upgrades after a rollback set user_version back to 1, keeping board rows', () => {
    const file = tempFile();
    const first = open(file);
    first.boards.ensureClient('i_ab12', 'i_ab12', 5);
    first.store.close();
    const raw = new Database(file);
    raw.pragma('user_version = 1');
    raw.close();
    const { store, boards } = open(file);
    expect(
      store.handle.pragma('user_version', { simple: true }) as number,
    ).toBe(2);
    expect(boards.clients().map((client) => client.clientId)).toEqual([
      'i_ab12',
    ]);
  });

  it('adds the upload tables to a database already at version 2', () => {
    const file = tempFile();
    const first = open(file);
    first.boards.ensureClient('i_ab12', 'i_ab12', 5);
    first.store.close();
    const raw = new Database(file);
    raw.exec('DROP TABLE board_sends; DROP TABLE board_refusals;');
    expect(raw.pragma('user_version', { simple: true })).toBe(2);
    raw.close();
    const { boards } = open(file);
    expect(boards.refusedBytes('1', 0)).toBeUndefined();
    boards.beginSend('nonce', 'l_0123456789abcdef', 7, 10);
    expect(boards.send('nonce')?.tries).toBe(1);
    expect(boards.clients()).toHaveLength(1);
  });

  it('refuses a database written by a newer Felicity', () => {
    const file = tempFile();
    const raw = new Database(file);
    raw.pragma('user_version = 3');
    raw.close();
    expect(() => new AgentStore(file)).toThrow(/newer Felicity version/);
  });
});

describe('BoardStore', () => {
  it('replaces a directory atomically and renames live links only', () => {
    const { boards } = open(':memory:');
    boards.putDirectory(
      'i_ab12',
      'Manager',
      [
        {
          teamId: 't_0123456789abcdef',
          teamName: 'Game',
          boardId: 'n_0123456789ab',
          boardName: 'Gameplay',
        },
      ],
      100,
    );
    boards.createLink(link());
    boards.putDirectory(
      'i_ab12',
      'Manager 2',
      [
        {
          teamId: 't_0123456789abcdef',
          teamName: 'Game renamed',
          boardId: 'n_0123456789ab',
          boardName: 'Gameplay renamed',
        },
      ],
      200,
    );
    expect(boards.link('l_0123456789abcdef')).toMatchObject({
      teamName: 'Game renamed',
      boardName: 'Gameplay renamed',
    });
    expect(boards.client('i_ab12')).toMatchObject({
      name: 'Manager 2',
      directoryAt: 200,
    });
    expect(boards.directorySize('i_ab12')).toBe(1);
    boards.putDirectory('i_ab12', 'Manager 2', [], 300);
    expect(boards.directorySize('i_ab12')).toBe(0);
    expect(boards.link('l_0123456789abcdef')?.boardName).toBe(
      'Gameplay renamed',
    );
  });

  it('keeps one live link per channel and per board', () => {
    const { boards } = open(':memory:');
    boards.createLink(link());
    expect(() =>
      boards.createLink(link({ linkId: 'l_1111111111111111' })),
    ).toThrow();
    expect(() =>
      boards.createLink(
        link({ linkId: 'l_2222222222222222', channelId: '200000000000000009' }),
      ),
    ).toThrow();
    expect(
      boards.closeLink('l_0123456789abcdef', 'detached', 'command', 20),
    ).toBe(true);
    expect(
      boards.closeLink('l_0123456789abcdef', 'detached', 'command', 21),
    ).toBe(false);
    expect(() =>
      boards.createLink(link({ linkId: 'l_3333333333333333' })),
    ).not.toThrow();
  });

  it('filters the directory by board, team and client', () => {
    const { boards } = open(':memory:');
    const entry = {
      teamId: 't_0123456789abcdef',
      teamName: 'Game',
      boardId: 'n_0123456789ab',
      boardName: 'Gameplay',
    };
    boards.putDirectory('i_ab12', 'Manager', [entry], 100);
    boards.putDirectory('i_cd34', 'Second', [entry], 100);
    expect(
      boards
        .searchDirectory({ boardId: entry.boardId }, 0)
        .map((row) => row.clientId),
    ).toEqual(['i_ab12', 'i_cd34']);
    expect(
      boards
        .searchDirectory({ boardId: entry.boardId, clientId: 'i_cd34' }, 0)
        .map((row) => row.clientId),
    ).toEqual(['i_cd34']);
    expect(
      boards.searchDirectory(
        { boardId: entry.boardId, teamId: 't_ffffffffffffffff' },
        0,
      ),
    ).toEqual([]);
    expect(boards.searchDirectory({ boardId: entry.boardId }, 101)).toEqual([]);
  });

  it('records mirrored posts, reply seqs and notices', () => {
    const { boards } = open(':memory:');
    boards.createLink(link({ status: 'active' }));
    boards.recordPost(
      'l_0123456789abcdef',
      42,
      [{ id: '300000000000000010', url: 'u' }],
      100,
    );
    expect(boards.link('l_0123456789abcdef')?.lastSeq).toBe(42);
    expect(boards.postMessages('l_0123456789abcdef', 42)).toEqual([
      '300000000000000010',
    ]);
    boards.recordMessageMap(
      '300000000000000020',
      'l_0123456789abcdef',
      42,
      100,
    );
    expect(
      boards.seqForMessage('300000000000000020', 'l_0123456789abcdef'),
    ).toBe(42);
    expect(
      boards.seqForMessage('300000000000000020', 'l_ffffffffffffffff'),
    ).toBeNull();
    expect(boards.claimNotice('boardreject:l_x', 600_000, 1000)).toBe(true);
    expect(boards.claimNotice('boardreject:l_x', 600_000, 1000 + 599_999)).toBe(
      false,
    );
    expect(boards.claimNotice('boardreject:l_x', 600_000, 1000 + 600_000)).toBe(
      true,
    );
  });

  it('tracks a per-client acked cursor and unacked events', () => {
    const { boards } = open(':memory:');
    const record = boards.createLink(link());
    boards.ensureClient(record.clientId, 'Manager', 50);
    const first = boards.appendEvent({
      clientId: record.clientId,
      linkId: record.linkId,
      kind: 'board.message',
      guildId: record.guildId,
      channelId: record.channelId,
      sourceMessageId: '300000000000000030',
      data: {},
      clock: true,
      createdAt: 100,
    });
    boards.appendEvent({
      clientId: record.clientId,
      linkId: record.linkId,
      kind: 'board.message',
      guildId: record.guildId,
      channelId: record.channelId,
      sourceMessageId: '300000000000000031',
      data: {},
      createdAt: 101,
    });
    expect(boards.pendingEventsForClient(record.clientId)).toBe(2);
    expect(boards.unackedMessages(record.linkId)).toBe(2);
    expect(boards.ackClient(record.clientId, first.cursor)).toBe(first.cursor);
    expect(boards.ackClient(record.clientId, 0)).toBe(first.cursor);
    expect(boards.unackedMessages(record.linkId)).toBe(1);
    expect(
      boards.clockedAcked(record.clientId, first.cursor).map((e) => e.cursor),
    ).toEqual([first.cursor]);
    expect(boards.newestClientCursor(record.clientId)).toBe(first.cursor + 1);
  });
});
