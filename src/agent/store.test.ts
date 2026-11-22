import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentStore, EVENT_RETENTION_MS } from './store.js';

const stores: AgentStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
function open(filename = ':memory:') {
  const store = new AgentStore(filename);
  stores.push(store);
  return store;
}

const chat = {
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
};

function event(n = 0) {
  return {
    kind: 'chat.message' as const,
    guildId: 'g',
    channelId: 'c',
    threadId: 't',
    conversationId: 'conv-1',
    sourceMessageId: `m${n}`,
    data: { n },
    createdAt: n,
  };
}

describe('AgentStore', () => {
  it('allows one open chat per conversation (D23) and reopening after close', () => {
    const store = open();
    store.createChat(chat);
    expect(() =>
      store.createChat({ ...chat, threadId: '900000000000000002' }),
    ).toThrow();
    expect(store.closeChat(chat.threadId, 'command', 20)).toBe(true);
    expect(store.closeChat(chat.threadId, 'command', 30)).toBe(false);
    store.createChat({ ...chat, threadId: '900000000000000002' });
    expect(store.openChatForConversation('conv-1')?.threadId).toBe(
      '900000000000000002',
    );
    expect(store.chat(chat.threadId)).toMatchObject({
      status: 'closed',
      closeReason: 'command',
      closedAt: 20,
    });
  });

  it('stores per-thread participants', () => {
    const store = open();
    store.createChat(chat);
    expect(store.addParticipant(chat.threadId, 'u1', 'owner', 5)).toBe(true);
    expect(store.addParticipant(chat.threadId, 'u1', 'owner', 6)).toBe(false);
    expect(store.isParticipant(chat.threadId, 'u1')).toBe(true);
    expect(store.isParticipant('other', 'u1')).toBe(false);
    expect(store.participants(chat.threadId)).toEqual([
      { id: 'u1', addedAt: 5 },
    ]);
    expect(store.removeParticipant(chat.threadId, 'u1')).toBe(true);
    expect(store.removeParticipant(chat.threadId, 'u1')).toBe(false);
  });

  it('issues increasing cursors, pages and acks monotonically', () => {
    const store = open();
    const cursors = [1, 2, 3].map((n) => store.appendEvent(event(n)).cursor);
    expect(cursors).toEqual([1, 2, 3]);
    expect(store.events(1, 10).map((e) => e.cursor)).toEqual([2, 3]);
    expect(store.events(0, 2)).toHaveLength(2);
    expect(store.event(2)).toMatchObject({ data: { n: 2 }, resolution: null });
    expect(store.ack(2)).toBe(2);
    expect(store.ack(1)).toBe(2);
    expect(store.latestCursor()).toBe(3);
  });

  it('prunes only acked events past retention, keeping cursors increasing', () => {
    const store = open();
    store.appendEvent(event(0));
    store.appendEvent(event(1));
    store.ack(1);
    store.prune(EVENT_RETENTION_MS + 100);
    expect(store.events(0, 10).map((e) => e.cursor)).toEqual([2]);
    expect(store.appendEvent(event(2)).cursor).toBe(3);
  });

  it('keeps idempotency results for 24 h', () => {
    const store = open();
    store.saveIdempotent('k', 'c', { messages: [{ id: '1' }] }, 0);
    expect(store.idempotent('k', 1000)).toEqual({
      channelId: 'c',
      result: { messages: [{ id: '1' }] },
    });
    expect(store.idempotent('k', 25 * 3600 * 1000)).toBeUndefined();
  });

  it('persists across reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-store-'));
    try {
      const file = join(dir, 'agent.sqlite');
      const first = new AgentStore(file);
      first.createChat(chat);
      first.appendEvent(event(1));
      first.ack(1);
      first.setLastPollAt(42);
      first.close();
      const second = open(file);
      expect(second.chat(chat.threadId)?.status).toBe('open');
      expect(second.ackedCursor()).toBe(1);
      expect(second.lastPollAt()).toBe(42);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
