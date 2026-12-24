/* eslint-disable @typescript-eslint/no-explicit-any -- loose JSON assertions */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../config.js';
import { createLogger } from '../../logger.js';
import { MinahBoards } from '../../discord/minah-boards.js';
import type { BoardIncomingMessage } from '../../discord/minah-boards.js';
import { sha256 } from '../auth.js';
import { ChatService } from '../chats.js';
import { CHANNEL, FakeDiscord, GUILD } from '../fake-discord.fixture.js';
import { ApiError, notFound } from '../http.js';
import { startAgent } from '../index.js';
import { OWNER_ID, RESTRICTED_REPLY } from '../owner.js';
import { Pacer } from '../pacer.js';
import { createRoutes } from '../routes.js';
import { closeServer, createAgentServer, listen } from '../server.js';
import { AgentStore } from '../store.js';
import { TypingLeases } from '../typing.js';
import { BoardFiles } from './files.js';
import { startHarness } from './harness.fixture.js';
import { createBoardRoutes } from './routes.js';
import { BoardService, planMessages } from './service.js';
import { BoardStore } from './store.js';

const AGENT = 'agent-token-offline';
const BOARDS = 'boards-token-offline';
const CLIENT_A = 'i_aaaa';
const CLIENT_B = 'i_bbbb';
const TEAM = 't_0123456789abcdef';
const BOARD = 'n_0123456789ab';
const BOARD2 = 'n_ba9876543210';
const CHANNEL2 = '200000000000000002';
const MIB = 1024 * 1024;
const CDN = 'https://cdn.discordapp.com/attachments/1/2';

interface Ctx {
  base: string;
  discord: FakeDiscord;
  store: AgentStore;
  boardStore: BoardStore;
  boards: BoardService;
  gate: MinahBoards;
  chats: ChatService;
  server: Server;
  controller: AbortController;
  typing: TypingLeases;
  dir: string;
  clock: { now: number };
  cdn: Map<string, { data: Buffer; delayMs?: number; status?: number }>;
  fetched: string[];
}

let h: Ctx;
let nextUserMessage = 500000000000000000n;

async function setup(capBytes?: number): Promise<Ctx> {
  const discord = new FakeDiscord();
  const store = new AgentStore(':memory:');
  const boardStore = new BoardStore(store.handle);
  const pacer = new Pacer({
    spacingMs: 0,
    globalPerSecond: 1000,
    maxPending: 4,
  });
  const typing = new TypingLeases((id) =>
    pacer.run(id, () => discord.typing(id), 'typing'),
  );
  const chats = new ChatService({
    store,
    discord,
    pacer,
    typing,
    logger: { warn: () => {} },
  });
  const clock = { now: Date.UTC(2026, 0, 10) };
  const dir = mkdtempSync(join(tmpdir(), 'boards-test-'));
  const cdn = new Map<
    string,
    { data: Buffer; delayMs?: number; status?: number }
  >();
  const fetched: string[] = [];
  const fakeFetch = (async (url: string | URL) => {
    fetched.push(String(url));
    const entry = cdn.get(String(url));
    if (entry?.delayMs) await new Promise((r) => setTimeout(r, entry.delayMs));
    if (!entry || entry.status)
      return new Response('nope', { status: entry?.status ?? 404 });
    return new Response(new Uint8Array(entry.data), { status: 200 });
  }) as typeof fetch;
  const boards = new BoardService({
    store: boardStore,
    discord,
    pacer,
    files: new BoardFiles(join(dir, 'board-files'), boardStore, capBytes),
    fetch: fakeFetch,
    logger: { warn: () => {} },
    now: () => clock.now,
  });
  const gate = new MinahBoards(boards, () => clock.now);
  const controller = new AbortController();
  const server = createAgentServer({
    router: createRoutes({ discord, chats, store, pacer, typing, boards }),
    boardsRouter: createBoardRoutes({ boards }),
    tokenSha256: sha256(AGENT),
    boardsTokenSha256: sha256(BOARDS),
    logger: { debug: () => {}, warn: () => {}, error: () => {} } as never,
    signal: controller.signal,
  });
  await listen(server, 0, '127.0.0.1');
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    discord,
    store,
    boardStore,
    boards,
    gate,
    chats,
    server,
    controller,
    typing,
    dir,
    clock,
    cdn,
    fetched,
  };
}

async function teardown(ctx: Ctx) {
  ctx.controller.abort();
  ctx.boards.stop();
  ctx.typing.close();
  await closeServer(ctx.server);
  ctx.store.close();
  rmSync(ctx.dir, { recursive: true, force: true });
}

beforeEach(async () => {
  h = await setup();
});
afterEach(async () => {
  await teardown(h);
});

async function api(
  method: string,
  path: string,
  body?: unknown,
  token: string | null = BOARDS,
  headers: Record<string, string> = {},
) {
  const all: Record<string, string> = { ...headers };
  if (token !== null) all.authorization = `Bearer ${token}`;
  let payload: BodyInit | undefined;
  if (Buffer.isBuffer(body)) payload = new Uint8Array(body);
  else if (body !== undefined) {
    all['content-type'] ??= 'application/json';
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${h.base}${path}`, {
    method,
    headers: all,
    ...(payload !== undefined ? { body: payload } : {}),
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  const isJson = response.headers.get('content-type')?.includes('json');
  return {
    status: response.status,
    headers: response.headers,
    raw: buffer,

    body: (isJson && buffer.length
      ? JSON.parse(buffer.toString())
      : undefined) as Record<string, any>,
  };
}

function message(
  content: string,
  options: {
    channelId?: string;
    author?: 'owner' | 'other';
    attachments?: BoardIncomingMessage['attachments'];
    replyTo?: string;
    attachable?: boolean;
  } = {},
): BoardIncomingMessage {
  nextUserMessage += 1n;
  const id = String(nextUserMessage);
  const channelId = options.channelId ?? CHANNEL;
  const author =
    options.author === 'other'
      ? {
          id: '300000000000000001',
          username: 'someone',
          displayName: 'Someone',
        }
      : { id: OWNER_ID, username: 'owner', displayName: 'Owner' };
  h.discord.messageStore.set(id, {
    id,
    channelId,
    guildId: GUILD,
    url: `https://discord.com/channels/${GUILD}/${channelId}/${id}`,
    author: { ...author, bot: false },
    fromFelicity: false,
    timestamp: new Date(0).toISOString(),
    editedTimestamp: null,
    content,
    attachments: options.attachments ?? [],
    embeds: [],
    replyTo: null,
    reactions: [],
  });
  return {
    id,
    channelId,
    guildId: GUILD,
    automated: false,
    content,
    cleanContent: content,
    author,
    attachments: options.attachments ?? [],
    replyToMessageId: options.replyTo ?? null,
    url: `https://discord.com/channels/${GUILD}/${channelId}/${id}`,
    attachableChannel: options.attachable ?? true,
  };
}

const sends = () => h.discord.ops('send').map((call) => call.args[0] as string);
const lastSend = () => sends().at(-1);

async function publish(clientId = CLIENT_A, boardId = BOARD, name = 'Manager') {
  const response = await api('PUT', `/v1/boards/clients/${clientId}`, {
    name,
    boards: [
      { teamId: TEAM, teamName: 'Game', boardId, boardName: 'Gameplay' },
    ],
  });
  expect(response.status).toBe(200);
}

/** Owner attaches BOARD in CHANNEL; returns the link id. */
async function attached(confirm = true): Promise<string> {
  await publish();
  await h.gate.handleMessage(message(`!minah board attach ${BOARD}`));
  const link = h.boardStore.liveLinkForChannel(CHANNEL)!;
  expect(link.status).toBe('pending');
  if (confirm) {
    const response = await api(
      'POST',
      `/v1/boards/links/${link.linkId}/confirm`,
      {
        teamName: 'Game',
        boardName: 'Gameplay',
      },
    );
    expect(response.status).toBe(200);
  }
  return link.linkId;
}

async function feed(clientId = CLIENT_A, after?: number) {
  const response = await api(
    'GET',
    `/v1/boards/clients/${clientId}/events${after === undefined ? '' : `?after=${after}`}`,
  );
  expect(response.status).toBe(200);
  return response.body as {
    events: { cursor: number; kind: string; data: Record<string, unknown> }[];
    nextCursor: number;
    ackedCursor: number;
  };
}

const post = (seq: number, extra: Record<string, unknown> = {}) => ({
  seq,
  at: '2026-01-10T00:00:00.000Z',
  author: { name: 'Implementor #2', type: 'agent' },
  kind: 'standard',
  auto: null,
  text: `post ${seq}`,
  skipped: 0,
  ...extra,
});

describe('A1/A4 auth scoping', () => {
  it('keeps the two tokens apart and accepts either on health', async () => {
    expect(
      (await api('GET', '/v1/chats/events', undefined, BOARDS)).status,
    ).toBe(401);
    expect(
      (await api('GET', '/v1/boards/clients', undefined, AGENT)).status,
    ).toBe(401);
    expect(
      (await api('GET', '/v1/boards/clients', undefined, null)).status,
    ).toBe(401);
    const viaBoards = await api('GET', '/v1/health', undefined, BOARDS);
    const viaAgent = await api('GET', '/v1/health', undefined, AGENT);
    expect(viaBoards.status).toBe(200);
    expect(viaAgent.status).toBe(200);
    expect(viaBoards.body.contractVersion).toBe('1.2');
    expect(viaBoards.body.boards).toEqual({
      enabled: true,
      clients: 0,
      clientsOnline: 0,
      activeLinks: 0,
    });
    expect((await api('GET', '/v1/boards/nothing-here')).status).toBe(404);
  });

  it('answers 404 with boards off (agent token) and 401 for the boards token (Q5)', async () => {
    const controller = new AbortController();
    const server = createAgentServer({
      router: createRoutes({
        discord: h.discord,
        chats: h.chats,
        store: h.store,
        pacer: new Pacer(),
        typing: h.typing,
      }),
      tokenSha256: sha256(AGENT),
      logger: { debug: () => {}, warn: () => {}, error: () => {} } as never,
      signal: controller.signal,
    });
    await listen(server, 0, '127.0.0.1');
    const { port } = server.address() as AddressInfo;
    const call = (token: string, path = '/v1/boards/clients') =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        headers: { authorization: `Bearer ${token}` },
      });
    const off = await call(AGENT);
    expect(off.status).toBe(404);
    expect(((await off.json()) as { error: { code: string } }).error.code).toBe(
      'not_found',
    );
    expect((await call(BOARDS)).status).toBe(401);
    const health = (await (await call(AGENT, '/v1/health')).json()) as {
      boards: unknown;
    };
    expect(health.boards).toBeNull();
    controller.abort();
    await closeServer(server);
  });

  it('wires the boards hash from the environment into startAgent (FA-1)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'boards-wiring-'));
    const config = loadConfig({
      DISCORD_TOKEN: 'unused-offline',
      DISCORD_CLIENT_ID: '123456789012345678',
      AGENT_API_ENABLED: 'true',
      AGENT_API_TOKEN_SHA256: sha256(AGENT).toString('hex'),
      MINAH_BOARDS_TOKEN_SHA256: sha256(BOARDS).toString('hex'),
      AGENT_API_HOST: '127.0.0.1',
      AGENT_API_PORT: '1',
    });
    const controller = new AbortController();
    const agent = await startAgent({
      // Port 0: any free port; the listener is closed right away.
      config: { ...config.agentApi!, port: 0 },
      client: { isReady: () => false } as unknown as Client,
      dataDir: dir,
      logger: createLogger('silent'),
      signal: controller.signal,
    });
    expect(agent.boards).toBeDefined();
    expect(agent.boards!.health().enabled).toBe(true);
    controller.abort();
    await agent.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('FB-3 board setup failure', () => {
  it('keeps the Dispatch API up with boards disabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'boards-fail-'));
    const probe = createAgentServer({
      router: createRoutes({
        discord: h.discord,
        chats: h.chats,
        store: h.store,
        pacer: new Pacer(),
        typing: h.typing,
      }),
      tokenSha256: sha256(AGENT),
      logger: { debug: () => {}, warn: () => {}, error: () => {} } as never,
      signal: new AbortController().signal,
    });
    await listen(probe, 0, '127.0.0.1');
    const { port } = probe.address() as AddressInfo;
    await closeServer(probe);
    vi.spyOn(BoardStore.prototype, 'resetPolling').mockImplementation(() => {
      throw Object.assign(new Error('disk I/O error'), { name: 'SqliteError' });
    });
    const logger = createLogger('silent');
    const warnings = vi.spyOn(logger, 'warn');
    const controller = new AbortController();
    try {
      const agent = await startAgent({
        config: {
          host: '127.0.0.1',
          port,
          tokenSha256: sha256(AGENT),
          boardsTokenSha256: sha256(BOARDS),
        },
        client: { isReady: () => false } as unknown as Client,
        dataDir: dir,
        logger,
        signal: controller.signal,
      });
      expect(agent.boards).toBeUndefined();
      expect(agent.chats).toBeDefined();
      expect(warnings).toHaveBeenCalledWith(
        expect.anything(),
        'Minah boards failed to start; continuing with boards disabled',
      );
      const call = (token: string, path: string) =>
        fetch(`http://127.0.0.1:${port}${path}`, {
          headers: { authorization: `Bearer ${token}` },
        });
      const health = await call(AGENT, '/v1/health');
      expect(health.status).toBe(200);
      expect(((await health.json()) as { boards: unknown }).boards).toEqual({
        enabled: false,
        clients: 0,
        clientsOnline: 0,
        activeLinks: 0,
      });
      // Dispatch routes keep working.
      expect((await call(AGENT, '/v1/chats')).status).toBe(200);
      // I5: every board route behaves exactly as with boards off (Q5).
      for (const [method, path] of [
        ['GET', '/v1/boards/clients'],
        ['PUT', '/v1/boards/clients/i_ab12'],
        ['GET', '/v1/boards/clients/i_ab12/events?after=0'],
        ['POST', '/v1/boards/links/l_0123456789abcdef/confirm'],
        ['POST', '/v1/boards/links/l_0123456789abcdef/posts'],
      ] as const) {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${AGENT}`,
            'content-type': 'application/json',
          },
          ...(method === 'GET' ? {} : { body: '{}' }),
        });
        expect([path, response.status]).toEqual([path, 404]);
        expect(
          ((await response.json()) as { error: { code: string } }).error.code,
        ).toBe('not_found');
      }
      expect((await call(BOARDS, '/v1/boards/clients')).status).toBe(401);
      controller.abort();
      await agent.close();
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('A2 owner gate and commands', () => {
  it('gives non-owners the restricted reply once per 5 minutes and nothing else', async () => {
    await publish();
    const first = await h.gate.handleMessage(
      message(`!minah board attach ${BOARD}`, { author: 'other' }),
    );
    expect(first.consumed).toBe(true);
    await h.gate.handleMessage(
      message(`!minah board status`, { author: 'other' }),
    );
    expect(sends()).toEqual([RESTRICTED_REPLY]);
    h.clock.now += 5 * 60 * 1000;
    await h.gate.handleMessage(
      message(`!minah board status`, { author: 'other' }),
    );
    expect(sends()).toEqual([RESTRICTED_REPLY, RESTRICTED_REPLY]);
    expect(h.boardStore.liveLinkForChannel(CHANNEL)).toBeUndefined();
    expect((await feed()).events).toEqual([]);
    // Ordinary messages in unattached channels are not the bridge's business.
    expect(
      (await h.gate.handleMessage(message('hello', { author: 'other' })))
        .consumed,
    ).toBe(false);
  });

  it('consumes every message in an attached channel; non-owners never reach Minah', async () => {
    await attached();
    const before = (await feed()).events.length;
    const other = await h.gate.handleMessage(
      message('hi board', { author: 'other' }),
    );
    expect(other).toEqual({ consumed: true, eventCursor: null });
    expect(lastSend()).toBe(RESTRICTED_REPLY);
    expect((await feed()).events.length).toBe(before);
    const owner = await h.gate.handleMessage(message('hi board'));
    expect(owner.consumed).toBe(true);
    expect(owner.eventCursor).toBeGreaterThan(0);
    const events = (await feed()).events;
    expect(events.at(-1)).toMatchObject({
      kind: 'board.message',
      data: { content: 'hi board', delayed: false, attachments: [] },
    });
    // Empty content without attachments: consumed, but no event.
    expect(await h.gate.handleMessage(message('   '))).toEqual({
      consumed: true,
      eventCursor: null,
    });
  });

  it('resolves none, one, ambiguous and qualified refs', async () => {
    await h.gate.handleMessage(message(`!minah board attach ${BOARD}`));
    expect(lastSend()).toContain(
      `No Minah has published a board with id \`${BOARD}\``,
    );
    await h.gate.handleMessage(message('!minah board attach `bad`ref`'));
    expect(lastSend()).toContain('with id `badref`');
    await publish(CLIENT_A);
    await publish(CLIENT_B, BOARD, 'Laptop');
    await h.gate.handleMessage(
      message(`!minah board attach \`${BOARD.toUpperCase()}\``),
    );
    expect(lastSend()).toBe(
      [
        `\`${BOARD}\` matches several boards; use one of:`,
        `\`${CLIENT_B}/${TEAM}/${BOARD}\` — Gameplay (team Game, Laptop)`,
        `\`${CLIENT_A}/${TEAM}/${BOARD}\` — Gameplay (team Game, Manager)`,
      ].join('\n'),
    );
    expect(h.boardStore.liveLinkForChannel(CHANNEL)).toBeUndefined();
    await h.gate.handleMessage(
      message(`!minah board attach ${CLIENT_B}/${TEAM}/${BOARD} 7`),
    );
    expect(lastSend()).toBe(
      'Attaching Minah board **Gameplay** (team Game, Laptop)… That Minah is offline; the board activates when it reconnects.',
    );
    const link = h.boardStore.liveLinkForChannel(CHANNEL)!;
    expect(link).toMatchObject({
      clientId: CLIENT_B,
      count: 7,
      status: 'pending',
    });
    expect(link.pendingReplyId).toBe(
      h.discord.ops('send').length
        ? [...h.discord.messageStore.values()].at(-1)!.id
        : null,
    );
    const events = (await feed(CLIENT_B)).events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'link.attach',
      data: {
        count: 7,
        link: {
          linkId: link.linkId,
          count: 7,
          guildName: 'Notifs',
          channelName: 'general',
        },
      },
    });
    expect((await feed(CLIENT_A)).events).toEqual([]);
  });

  it('refuses bad channels, missing permissions, a linked channel and a linked board', async () => {
    await publish();
    await h.gate.handleMessage(
      message(`!minah board attach ${BOARD}`, { attachable: false }),
    );
    expect(lastSend()).toBe(
      'Boards can be attached to text channels and threads only.',
    );
    h.discord.channels.set(CHANNEL, {
      ...h.discord.channels.get(CHANNEL)!,
      canSend: false,
    });
    await h.gate.handleMessage(message(`!minah board attach ${BOARD}`));
    expect(lastSend()).toBe(
      'I need View Channel, Read Message History and Send Messages here (Send Messages in Threads for threads).',
    );
    h.discord.channels.set(CHANNEL, {
      ...h.discord.channels.get(CHANNEL)!,
      canSend: true,
    });
    await h.gate.handleMessage(message(`!minah board attach ${BOARD}`));
    await h.gate.handleMessage(message(`!minah board attach ${BOARD}`));
    expect(lastSend()).toBe(
      'This channel is already attached to board **Gameplay** (Manager). Use `!minah board detach` first.',
    );
    await h.gate.handleMessage(
      message(`!minah board attach ${BOARD}`, { channelId: CHANNEL2 }),
    );
    expect(lastSend()).toBe(
      `Board **Gameplay** is already attached to https://discord.com/channels/${GUILD}/${CHANNEL}. Detach it there first.`,
    );
  });

  it('answers status, auto and detach as replies', async () => {
    await h.gate.handleMessage(message('!minah board status'));
    expect(lastSend()).toBe(
      'No Minah board is attached here. Use `!minah board attach <board id>`.',
    );
    const linkId = await attached();
    await feed(); // marks the client as recently online
    const status = message('!minah board status');
    await h.gate.handleMessage(status);
    expect(lastSend()).toBe(
      'Minah board **Gameplay** · team Game · Manager · active\nMinah online · automatic posts: notify · 0 message(s) waiting for Minah',
    );
    expect(h.discord.ops('send').at(-1)!.args[1]).toMatchObject({
      replyTo: status.id,
    });
    await h.gate.handleMessage(message('!minah board auto all'));
    expect(lastSend()).toBe('-# Automatic posts: all.');
    const detach = message('!minah board detach');
    await h.gate.handleMessage(detach);
    expect(lastSend()).toBe(
      '-# Detached from Minah board **Gameplay**. Board posts are no longer mirrored here.',
    );
    expect(h.discord.ops('send').at(-1)!.args[1]).toMatchObject({
      replyTo: detach.id,
    });
    const kinds = (await feed()).events.map((event) => event.kind);
    expect(kinds).toEqual(['link.attach', 'link.updated', 'link.detached']);
    expect(h.boardStore.link(linkId)).toMatchObject({
      status: 'detached',
      closeReason: 'command',
    });
    await h.gate.handleMessage(message('!minah board detach'));
    expect(lastSend()).toBe('No Minah board is attached here.');
    await h.gate.handleMessage(message('!minah board wat'));
    expect(lastSend()).toMatch(/^Usage: /);
  });
});

describe('A4 feed isolation, confirm/reject/detach', () => {
  it('keeps per-client feeds and cursors, and leaves the Dispatch feed alone', async () => {
    const dispatchBefore = await api(
      'GET',
      '/v1/chats/events',
      undefined,
      AGENT,
    );
    await publish(CLIENT_A);
    await publish(CLIENT_B, BOARD2, 'Laptop');
    await h.gate.handleMessage(message(`!minah board attach ${BOARD}`));
    await h.gate.handleMessage(
      message(`!minah board attach ${BOARD2}`, { channelId: CHANNEL2 }),
    );
    const a = await feed(CLIENT_A);
    const b = await feed(CLIENT_B);
    expect(a.events).toHaveLength(1);
    expect(b.events).toHaveLength(1);
    expect(a.events[0]!.cursor).not.toBe(b.events[0]!.cursor);
    expect(
      (
        await api('POST', `/v1/boards/clients/${CLIENT_A}/events/ack`, {
          cursor: a.nextCursor,
        })
      ).status,
    ).toBe(200);
    expect((await feed(CLIENT_A)).events).toEqual([]);
    expect((await feed(CLIENT_B)).ackedCursor).toBe(0);
    expect(
      (
        await api('POST', `/v1/boards/clients/${CLIENT_A}/events/ack`, {
          cursor: 999,
        })
      ).status,
    ).toBe(400);
    const dispatchAfter = await api(
      'GET',
      '/v1/chats/events',
      undefined,
      AGENT,
    );
    expect(dispatchAfter.body).toEqual(dispatchBefore.body);
    const clients = await api('GET', '/v1/boards/clients');
    expect(clients.body.clients).toHaveLength(2);
    expect(
      clients.body.clients.find(
        (c: { clientId: string }) => c.clientId === CLIENT_B,
      ),
    ).toMatchObject({
      pendingLinks: 1,
      pendingEvents: 1,
      online: true,
    });
  });

  it('confirms once, rejects with Felicity text and detaches idempotently', async () => {
    const linkId = await attached(false);
    const confirm = () =>
      api('POST', `/v1/boards/links/${linkId}/confirm`, {
        teamName: 'Game 2',
        boardName: 'Gameplay 2',
      });
    expect((await confirm()).body.link).toMatchObject({
      status: 'active',
      boardName: 'Gameplay 2',
    });
    expect(lastSend()).toBe(
      'Attached Minah board **Gameplay 2** (team Game 2, Manager). Owner messages here are posted to the board; board posts appear here. Automatic posts: notify.',
    );
    const count = sends().length;
    expect((await confirm()).status).toBe(200);
    expect(sends().length).toBe(count);
    expect(
      (
        await api('POST', `/v1/boards/links/${linkId}/reject`, {
          reason: 'board_missing',
        })
      ).body.error.code,
    ).toBe('link_active');
    expect(
      (
        await api('POST', `/v1/boards/links/${linkId}/detach`, {
          reason: 'minah',
          detail: 'Board archived.',
        })
      ).body.link,
    ).toMatchObject({ status: 'detached', closeReason: 'minah' });
    expect(lastSend()).toBe('-# Detached from Minah. Board archived.');
    expect(
      (
        await api('POST', `/v1/boards/links/${linkId}/detach`, {
          reason: 'board_deleted',
        })
      ).status,
    ).toBe(200);
    expect(sends().length).toBe(count + 1);
    expect((await confirm()).body.error.code).toBe('link_closed');
    // Minah-initiated detach emits nothing.
    expect((await feed()).events.map((event) => event.kind)).toEqual([
      'link.attach',
    ]);
  });

  it('rejects pending links with the right texts', async () => {
    const linkId = await attached(false);
    const rejected = await api('POST', `/v1/boards/links/${linkId}/reject`, {
      reason: 'board_missing',
    });
    expect(rejected.body).toMatchObject({
      replied: true,
      link: { status: 'rejected', closeReason: 'rejected' },
    });
    expect(lastSend()).toBe(`No board \`${BOARD}\` exists in Manager anymore.`);
    expect(
      (
        await api('POST', `/v1/boards/links/${linkId}/reject`, {
          reason: 'board_missing',
        })
      ).body.replied,
    ).toBe(false);
    await h.gate.handleMessage(message(`!minah board attach ${BOARD}`));
    const second = h.boardStore.liveLinkForChannel(CHANNEL)!.linkId;
    expect(
      (
        await api('POST', `/v1/boards/links/${second}/reject`, {
          reason: 'error',
        })
      ).status,
    ).toBe(400);
    await api('POST', `/v1/boards/links/${second}/reject`, {
      reason: 'error',
      detail: 'disk full',
    });
    expect(lastSend()).toBe("Manager couldn't attach the board: disk full");
  });
});

describe('A4.2 mirrored posts', () => {
  it('renders, splits, replays and refuses inactive links', async () => {
    const linkId = await attached();
    const first = await api(
      'POST',
      `/v1/boards/links/${linkId}/posts`,
      post(1),
    );
    expect(first.status).toBe(201);
    expect(lastSend()).toBe('**Implementor #2**\npost 1');
    const long = await api(
      'POST',
      `/v1/boards/links/${linkId}/posts`,
      post(2, {
        text: 'x'.repeat(2500),
        kind: 'alert',
        auto: 'error',
        skipped: 1,
      }),
    );
    expect(long.body.messages).toHaveLength(2);
    expect(
      sends()
        .at(-2)!
        .startsWith(
          '-# ⚠️ 1 earlier board post was not mirrored (backlog).\n⚠️ x',
        ),
    ).toBe(true);
    const replay = await api(
      'POST',
      `/v1/boards/links/${linkId}/posts`,
      post(2),
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({
      messages: long.body.messages,
      replayed: true,
    });
    expect(
      (await api('GET', `/v1/boards/links/${linkId}`)).body.link.lastSeq,
    ).toBe(2);
    await h.gate.handleMessage(message('!minah board detach'));
    const inactive = await api(
      'POST',
      `/v1/boards/links/${linkId}/posts`,
      post(3),
    );
    expect(inactive.status).toBe(409);
    expect(inactive.body.error.code).toBe('link_inactive');
    expect(inactive.body.link.status).toBe('detached');
  });

  it('serialises concurrent posts of one link and passes 429 backlog through', async () => {
    const linkId = await attached();
    const results = await Promise.all(
      [3, 1, 2].map((seq) =>
        api('POST', `/v1/boards/links/${linkId}/posts`, post(seq)),
      ),
    );
    expect(results.map((result) => result.status)).toEqual([201, 200, 200]);
    const backlog = await api(
      'POST',
      `/v1/boards/links/${linkId}/posts`,
      post(4, { text: 'y'.repeat(9000) }),
    );
    expect(backlog.status).toBe(429);
    expect(backlog.body.error.code).toBe('backlogged');
    expect(backlog.headers.get('retry-after')).not.toBeNull();
  });

  it('detaches on a vanished channel and answers 404 (A6)', async () => {
    const linkId = await attached();
    h.discord.channels.delete(CHANNEL);
    const response = await api(
      'POST',
      `/v1/boards/links/${linkId}/posts`,
      post(1),
    );
    expect(response.status).toBe(404);
    expect(h.boardStore.link(linkId)).toMatchObject({
      status: 'detached',
      closeReason: 'channel_deleted',
    });
    expect((await feed()).events.at(-1)).toMatchObject({
      kind: 'link.detached',
      data: { reason: 'channel_deleted' },
    });
    expect(h.discord.calls.some((call) => call.op === 'probe')).toBe(true);
  });

  it('detaches a deleted thread as thread_deleted (I3)', async () => {
    const linkId = await attached();
    h.discord.channels.delete(CHANNEL);
    h.discord.missingThreads.add(CHANNEL);
    const response = await api(
      'POST',
      `/v1/boards/links/${linkId}/posts`,
      post(1),
    );
    expect(response.status).toBe(404);
    expect(h.boardStore.link(linkId)!.closeReason).toBe('thread_deleted');
  });

  it('keeps the link active when Felicity lost access (I3, 50001)', async () => {
    const linkId = await attached();
    h.discord.inaccessible.add(CHANNEL);
    const response = await api(
      'POST',
      `/v1/boards/links/${linkId}/posts`,
      post(1),
    );
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('missing_permissions');
    expect(h.boardStore.link(linkId)).toMatchObject({
      status: 'active',
      closeReason: null,
    });
    expect(
      (await feed()).events.filter((event) => event.kind === 'link.detached'),
    ).toEqual([]);
    h.discord.inaccessible.delete(CHANNEL);
    const retry = await api(
      'POST',
      `/v1/boards/links/${linkId}/posts`,
      post(1),
    );
    expect(retry.status).toBe(201);
  });

  it('keeps the link active when a send is refused with 403 (I3, 50013)', async () => {
    const linkId = await attached();
    h.discord.failSendWith = new ApiError(
      403,
      'missing_permissions',
      'Felicity lacks access or permission for sending',
    );
    const response = await api(
      'POST',
      `/v1/boards/links/${linkId}/posts`,
      post(1),
    );
    expect(response.status).toBe(403);
    expect(h.boardStore.link(linkId)!.status).toBe('active');
  });

  it('does not detach when the channel check itself fails', async () => {
    const linkId = await attached();
    h.discord.failSendWith = notFound('Channel not found');
    h.discord.probeChannel = async () => ({ state: 'unknown' });
    const response = await api(
      'POST',
      `/v1/boards/links/${linkId}/posts`,
      post(1),
    );
    expect(response.status).toBe(502);
    expect(h.boardStore.link(linkId)!.status).toBe('active');
  });
});

describe('A4.3 results', () => {
  it('maps posted messages, clears the clock and resolves replyToSeq', async () => {
    const linkId = await attached();
    const sent = message('to the board');
    const { eventCursor } = await h.gate.handleMessage(sent);
    expect(
      h.discord.messageStore.get(sent.id)!.reactions.map((r) => r.emoji),
    ).toEqual(['🕓']);
    const result = await api(
      'POST',
      `/v1/boards/clients/${CLIENT_A}/events/${eventCursor}/result`,
      { status: 'posted', seq: 43 },
    );
    expect(result.body.result).toEqual({ status: 'posted', seq: 43 });
    expect(h.discord.messageStore.get(sent.id)!.reactions).toEqual([]);
    const again = await api(
      'POST',
      `/v1/boards/clients/${CLIENT_A}/events/${eventCursor}/result`,
      { status: 'rejected', reason: 'error' },
    );
    expect(again.body.result).toEqual({ status: 'posted', seq: 43 });
    expect(
      (
        await api(
          'POST',
          `/v1/boards/clients/${CLIENT_B}/events/${eventCursor}/result`,
          { status: 'posted', seq: 1 },
        )
      ).status,
    ).toBe(404);
    const reply = await h.gate.handleMessage(
      message('answer', { replyTo: sent.id }),
    );
    const event = h.boardStore.event(reply.eventCursor!)!;
    expect(event.data.replyToSeq).toBe(43);
    const attach = (await feed()).events.find((e) => e.kind === 'link.attach')!;
    expect(
      (
        await api(
          'POST',
          `/v1/boards/clients/${CLIENT_A}/events/${attach.cursor}/result`,
          { status: 'posted', seq: 1 },
        )
      ).body.error.code,
    ).toBe('wrong_event_kind');
    expect(linkId).toMatch(/^l_/);
  });

  it('reacts ❌ on rejection and replies at most once per 10 minutes', async () => {
    await attached();
    const one = await h.gate.handleMessage(message('a'));
    const two = await h.gate.handleMessage(message('b'));
    await api(
      'POST',
      `/v1/boards/clients/${CLIENT_A}/events/${one.eventCursor}/result`,
      { status: 'rejected', reason: 'board_missing' },
    );
    expect(lastSend()).toBe('-# Not posted: the Minah board no longer exists.');
    const count = sends().length;
    await api(
      'POST',
      `/v1/boards/clients/${CLIENT_A}/events/${two.eventCursor}/result`,
      { status: 'rejected', reason: 'invalid', detail: 'too long' },
    );
    expect(sends().length).toBe(count);
    expect(h.discord.ops('react').map((call) => call.args[1])).toEqual([
      '🕓',
      '🕓',
      '❌',
      '❌',
    ]);
  });

  it('clears the clock on ack', async () => {
    await attached();
    const sent = message('later');
    const { eventCursor } = await h.gate.handleMessage(sent);
    await api('POST', `/v1/boards/clients/${CLIENT_A}/events/ack`, {
      cursor: eventCursor,
    });
    expect(h.discord.messageStore.get(sent.id)!.reactions).toEqual([]);
  });
});

describe('A6/A7 lifecycle and pruning', () => {
  it('detaches on channel, thread and guild removal', async () => {
    const linkId = await attached();
    await h.gate.channelDeleted(CHANNEL);
    expect(h.boardStore.link(linkId)!.closeReason).toBe('channel_deleted');
    await h.gate.handleMessage(message(`!minah board attach ${BOARD}`));
    const second = h.boardStore.liveLinkForChannel(CHANNEL)!.linkId;
    await h.gate.threadDeleted(CHANNEL);
    expect(h.boardStore.link(second)!.closeReason).toBe('thread_deleted');
    await h.gate.handleMessage(message(`!minah board attach ${BOARD}`));
    const third = h.boardStore.liveLinkForChannel(CHANNEL)!.linkId;
    await h.gate.guildRemoved(GUILD);
    expect(h.boardStore.link(third)!.closeReason).toBe('guild_removed');
    const reasons = (await feed()).events
      .filter((event) => event.kind === 'link.detached')
      .map((event) => event.data.reason);
    expect(reasons).toEqual([
      'channel_deleted',
      'thread_deleted',
      'guild_removed',
    ]);
  });

  it('expires old events, times out attaches and drops gone clients', async () => {
    await publish(CLIENT_B, BOARD2, 'Laptop');
    await h.gate.handleMessage(
      message(`!minah board attach ${BOARD2}`, { channelId: CHANNEL2 }),
    );
    const pendingB = h.boardStore.liveLinkForChannel(CHANNEL2)!.linkId;
    await attached();
    const waiting = message('never delivered');
    const quiet = message('answered');
    const w = await h.gate.handleMessage(waiting);
    const q = await h.gate.handleMessage(quiet);
    await api(
      'POST',
      `/v1/boards/clients/${CLIENT_A}/events/${q.eventCursor}/result`,
      { status: 'posted', seq: 9 },
    );
    const reactsBefore = h.discord.ops('react').length;
    h.clock.now += 8 * 24 * 60 * 60 * 1000;
    await h.boards.prune();
    expect(h.boardStore.event(w.eventCursor!)).toBeUndefined();
    expect(h.boardStore.event(q.eventCursor!)).toBeUndefined();
    expect(
      h.discord.messageStore.get(waiting.id)!.reactions.map((r) => r.emoji),
    ).toEqual(['❌']);
    expect(h.discord.messageStore.get(quiet.id)!.reactions).toEqual([]);
    expect(h.discord.ops('react').length).toBe(reactsBefore + 1);
    expect(h.boardStore.link(pendingB)).toMatchObject({
      status: 'rejected',
      closeReason: 'timeout',
    });
    expect(sends()).toContain(
      '-# Attach timed out: Laptop did not respond within 7 days.',
    );
    h.clock.now += 30 * 24 * 60 * 60 * 1000;
    await h.boards.prune();
    expect(sends()).toContain(
      '-# Detached: Manager has not connected for 30 days.',
    );
    expect(h.boardStore.client(CLIENT_A)).toBeUndefined();
  });
});

describe('IMG-A inbound images', () => {
  const att = (
    id: string,
    extra: Partial<BoardIncomingMessage['attachments'][number]> = {},
  ) => ({
    id,
    filename: `${id}.png`,
    url: `${CDN}/${id}.png`,
    contentType: 'image/png',
    size: 4,
    ...extra,
  });

  it('stores CDN images, serves them by fetchPath and reports why others were not stored', async () => {
    await attached();
    h.cdn.set(`${CDN}/1.png`, { data: Buffer.from('PNG1') });
    h.cdn.set(`${CDN}/5.png`, { data: Buffer.from('PNG5') });
    const result = await h.gate.handleMessage(
      message('pics', {
        attachments: [
          att('1'),
          att('2', { contentType: 'application/pdf', filename: 'r.pdf' }),
          att('3', { size: 9 * MIB }),
          att('4'),
          att('5', { url: 'https://evil.example/5.png' }),
          att('6', {
            url: 'https://evil.example/6.txt',
            contentType: 'text/plain',
            filename: 'notes.txt',
          }),
        ],
      }),
    );
    const event = (await feed()).events.find(
      (e) => e.cursor === result.eventCursor,
    )!;
    const attachments = event.data.attachments as {
      id: string;
      stored: boolean;
      storeError: string | null;
      isImage: boolean;
      fetchPath: string | null;
    }[];
    expect(
      attachments.map((a) => [a.id, a.stored, a.storeError, a.isImage]),
    ).toEqual([
      ['1', true, null, true],
      ['2', false, 'not_image', false],
      ['3', false, 'too_large', true],
      ['4', false, 'download_failed', true],
      ['5', false, 'download_failed', true],
      // I4: a non-image is not_image even from a refused host.
      ['6', false, 'not_image', false],
    ]);
    expect(h.fetched).not.toContain('https://evil.example/5.png');
    expect(attachments[0]!.fetchPath).toBe(
      `/v1/boards/clients/${CLIENT_A}/events/${result.eventCursor}/attachments/1`,
    );
    const served = await api('GET', attachments[0]!.fetchPath!);
    expect(served.status).toBe(200);
    expect(served.raw.toString()).toBe('PNG1');
    expect(served.headers.get('content-type')).toBe('image/png');
    expect(served.headers.get('content-disposition')).toBe(
      "attachment; filename*=UTF-8''1.png",
    );
    expect(
      (
        await api(
          'GET',
          `/v1/boards/clients/${CLIENT_B}/events/${result.eventCursor}/attachments/1`,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await api(
          'GET',
          `/v1/boards/clients/${CLIENT_A}/events/${result.eventCursor}/attachments/4`,
        )
      ).status,
    ).toBe(404);
  });

  it('keeps message order behind a slow download', async () => {
    await attached();
    h.cdn.set(`${CDN}/7.png`, { data: Buffer.from('slow'), delayMs: 80 });
    const slow = h.gate.handleMessage(
      message('with image', { attachments: [att('7')] }),
    );
    const fast = h.gate.handleMessage(message('text after'));
    const [a, b] = await Promise.all([slow, fast]);
    expect(a.eventCursor!).toBeLessThan(b.eventCursor!);
  });

  it('skips downloads beyond the storage cap', async () => {
    await teardown(h);
    h = await setup(6);
    await attached();
    h.cdn.set(`${CDN}/8.png`, { data: Buffer.from('1234') });
    h.cdn.set(`${CDN}/9.png`, { data: Buffer.from('5678') });
    const result = await h.gate.handleMessage(
      message('two', { attachments: [att('8'), att('9')] }),
    );
    const data = h.boardStore.event(result.eventCursor!)!.data as {
      attachments: { storeError: string | null }[];
    };
    expect(data.attachments.map((a) => a.storeError)).toEqual([
      null,
      'storage_full',
    ]);
  });

  it('deletes inbound files with their events', async () => {
    await attached();
    h.cdn.set(`${CDN}/1.png`, { data: Buffer.from('PNG1') });
    const result = await h.gate.handleMessage(
      message('pic', { attachments: [att('1')] }),
    );
    await api('POST', `/v1/boards/clients/${CLIENT_A}/events/ack`, {
      cursor: result.eventCursor,
    });
    expect(h.boardStore.allFiles()).toHaveLength(1);
    h.clock.now += 8 * 24 * 60 * 60 * 1000;
    await feed(); // keep the client alive
    await h.boards.prune();
    expect(h.boardStore.allFiles()).toHaveLength(0);
    expect(readdirSync(join(h.dir, 'board-files'))).toEqual([]);
  });
});

describe('IMG-A staged images and posts with files', () => {
  const stage = (
    linkId: string,
    seq: number,
    index: number,
    data: Buffer,
    mime = 'image/png',
    name = `img${index}.png`,
  ) =>
    api(
      'PUT',
      `/v1/boards/links/${linkId}/posts/${seq}/files/${index}`,
      data,
      BOARDS,
      {
        'content-type': mime,
        'x-filename': encodeURIComponent(name),
      },
    );

  it('stages with checks: mime, size, 409, replay and 507', async () => {
    const linkId = await attached();
    const ok = await stage(
      linkId,
      1,
      0,
      Buffer.from('abc'),
      'image/png',
      'Ä b.png',
    );
    expect(ok.status).toBe(201);
    expect(ok.body).toEqual({
      index: 0,
      size: 3,
      sha256:
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    });
    expect(
      (await stage(linkId, 1, 1, Buffer.from('<svg/>'), 'image/svg+xml')).body
        .error.message,
    ).toBe('unsupported file type');
    const big = await stage(linkId, 1, 2, Buffer.alloc(20 * MIB + 1));
    expect(big.status).toBe(413);
    expect(big.body.limitBytes).toBe(20 * MIB);
    expect((await stage(linkId, 1, 2, Buffer.alloc(20 * MIB))).status).toBe(
      201,
    );
    // Over 64 KiB is fine here but nowhere else.
    expect(
      (
        await api('POST', `/v1/boards/links/${linkId}/posts`, {
          text: 'x'.repeat(70_000),
        })
      ).status,
    ).toBe(413);
    await api('POST', `/v1/boards/links/${linkId}/posts`, post(1));
    expect((await stage(linkId, 1, 0, Buffer.from('abc'))).body).toEqual({
      replayed: true,
    });
    await teardown(h);
    h = await setup(10);
    const small = await attached();
    expect((await stage(small, 1, 0, Buffer.from('12345678'))).status).toBe(
      201,
    );
    expect((await stage(small, 1, 0, Buffer.from('87654321'))).status).toBe(
      201,
    ); // replaces
    const full = await stage(small, 1, 1, Buffer.from('123'));
    expect(full.status).toBe(507);
    expect(full.body.error.code).toBe('storage_full');
    await h.gate.handleMessage(message('!minah board detach'));
    expect((await stage(small, 2, 0, Buffer.from('1'))).status).toBe(409);
  });

  it('uploads all files in one message, deletes the staging dir and validates references', async () => {
    const linkId = await attached();
    const four = Buffer.alloc(4 * MIB, 1);
    for (const index of [0, 1, 2]) await stage(linkId, 1, index, four);
    const files = [0, 1, 2].map((index) => ({
      index,
      name: `p${index}.png`,
      mime: 'image/png',
      size: four.length,
    }));
    expect(
      (
        await api(
          'POST',
          `/v1/boards/links/${linkId}/posts`,
          post(1, { files: [{ ...files[0]!, index: 5 }] }),
        )
      ).body.error.message,
    ).toBe('file 5 is not staged');
    expect(
      (
        await api(
          'POST',
          `/v1/boards/links/${linkId}/posts`,
          post(1, { files: [{ ...files[0]!, size: 3 }] }),
        )
      ).status,
    ).toBe(400);
    const sent = await api(
      'POST',
      `/v1/boards/links/${linkId}/posts`,
      post(1, { text: '', files, fileNotes: ['report.pdf (2.1 MB)'] }),
    );
    expect(sent.status).toBe(201);
    expect(sent.body.messages).toHaveLength(1);
    const calls = h.discord.ops('send').slice(-1);
    expect(calls[0]!.args[0]).toBe('-# 📎 report.pdf (2.1 MB) (not uploaded)');
    expect(
      h.discord.files.get(sent.body.messages[0].id)!.map((f) => f.filename),
    ).toEqual(['p0.png', 'p1.png', 'p2.png']);
    expect(h.boardStore.stagedFiles(linkId, 1)).toEqual([]);
    expect(readdirSync(join(h.dir, 'board-files'))).toEqual([]);
  });

  it('passes Discord attachment-too-large through as 502', async () => {
    const linkId = await attached();
    await stage(linkId, 1, 0, Buffer.from('img'));
    h.discord.failSendWith = new ApiError(
      502,
      'discord_error',
      'Discord rejected an attachment as too large',
    );
    const response = await api(
      'POST',
      `/v1/boards/links/${linkId}/posts`,
      post(1, {
        files: [{ index: 0, name: 'a.png', mime: 'image/png', size: 3 }],
      }),
    );
    expect(response.status).toBe(502);
    expect(response.body.error.message).toBe(
      'Discord rejected an attachment as too large',
    );
    expect(h.boardStore.link(linkId)!.lastSeq).toBe(0);
  });

  it('logs a failing background prune instead of rejecting (FB-1)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const failure = Object.assign(new Error('database or disk is full'), {
        name: 'SqliteError',
      });
      vi.spyOn(h.boardStore, 'deleteAckedBefore').mockImplementation(() => {
        throw failure;
      });
      const warnings: [object, string][] = [];
      const service = new BoardService({
        store: h.boardStore,
        discord: h.discord,
        pacer: new Pacer({
          spacingMs: 0,
          globalPerSecond: 1000,
          maxPending: 4,
        }),
        logger: { warn: (details, text) => warnings.push([details, text]) },
        now: () => h.clock.now,
      });
      await service.start();
      await new Promise((resolve) => setImmediate(resolve));
      expect(warnings).toEqual([
        [{ errorType: 'SqliteError' }, 'Minah board prune failed'],
      ]);
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      await new Promise((resolve) => setImmediate(resolve));
      expect(warnings).toHaveLength(2);
      service.stop();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('prunes stale and already-sent staged files', async () => {
    const linkId = await attached();
    await stage(linkId, 5, 0, Buffer.from('old'));
    await stage(linkId, 6, 0, Buffer.from('new'));
    h.boardStore.recordPost(linkId, 5, [], h.clock.now);
    await h.boards.prune();
    expect(h.boardStore.allFiles().map((f) => f.seq)).toEqual([6]);
    h.clock.now += 25 * 60 * 60 * 1000;
    await feed();
    await h.boards.prune();
    expect(h.boardStore.allFiles()).toEqual([]);
  });

  it('plans messages within 10 files and a byte budget', () => {
    const file = (size: number) => ({
      name: 'f',
      path: '/f',
      size,
      contentType: 'image/png',
    });
    const plan = (chunks: string[], sizes: number[], budget?: number) =>
      planMessages(chunks, sizes.map(file), budget).map((g) => [
        g.content,
        g.files.length,
      ]);
    expect(plan(['a', 'b'], [18 * MIB, 18 * MIB, 18 * MIB])).toEqual([
      ['a', 0],
      ['b', 3],
    ]);
    expect(plan(['a'], [4 * MIB, 4 * MIB, 4 * MIB], 10 * MIB)).toEqual([
      ['a', 2],
      ['', 1],
    ]);
    expect(plan(['a'], [40 * MIB, 3 * MIB, 30 * MIB], 25 * MIB)).toEqual([
      ['a', 1],
      ['', 1],
      ['', 1],
    ]);
    expect(plan(['a'], Array<number>(10).fill(1))).toEqual([['a', 10]]);
  });
});

describe('board videos', () => {
  const upload = async (
    linkId: string,
    seq: number,
    sizes: number[],
    extra: Record<string, unknown> = {},
  ) => {
    const files = [];
    for (const [index, size] of sizes.entries()) {
      const name = `part${index + 1}.mp4`;
      const staged = await api(
        'PUT',
        `/v1/boards/links/${linkId}/posts/${seq}/files/${index}`,
        Buffer.alloc(size, index + 1),
        BOARDS,
        { 'content-type': 'video/mp4', 'x-filename': name },
      );
      expect(staged.status).toBe(201);
      files.push({ index, name, mime: 'video/mp4', size });
    }
    return post(seq, { text: '', files, ...extra });
  };
  const send = (linkId: string, body: unknown) =>
    api('POST', `/v1/boards/links/${linkId}/posts`, body);
  /** Felicity's messages with files or text, without the attach replies. */
  const shown = () =>
    [...h.discord.messageStore.values()]
      .filter((message) => message.fromFelicity && !message.replyTo)
      .map((message) => [
        message.content,
        message.attachments.map((file) => file.filename),
      ]);

  it('shows a post of only videos as one message without any text', async () => {
    const linkId = await attached();
    const before = shown().length;
    const sent = await send(linkId, await upload(linkId, 1, [900, 901, 902]));
    expect(sent.status).toBe(201);
    expect(shown().slice(before)).toEqual([
      ['', ['part1.mp4', 'part2.mp4', 'part3.mp4']],
    ]);
  });

  it('takes the limit of the server and refuses a larger file by its headers', async () => {
    const linkId = await attached();
    const stage = (size: number, mime = 'video/webm') =>
      api(
        'PUT',
        `/v1/boards/links/${linkId}/posts/1/files/0`,
        Buffer.alloc(size),
        BOARDS,
        { 'content-type': mime, 'x-filename': 'v' },
      );
    h.discord.uploadLimitBytes = 1000;
    const refused = await stage(1001);
    expect([refused.status, refused.body.limitBytes]).toEqual([413, 1000]);
    expect(refused.body.error.code).toBe('payload_too_large');
    expect((await stage(1000, 'video/quicktime')).status).toBe(201);
    h.discord.uploadLimitBytes = 50 * MIB;
    expect((await stage(21 * MIB)).status).toBe(201);
    expect((await stage(5, 'video/x-matroska')).status).toBe(400);
    expect(readdirSync(join(h.dir, 'board-files/out', linkId, '1'))).toEqual([
      '0',
    ]);
  });

  it('answers a client that is still sending a refused file', async () => {
    const linkId = await attached();
    const { hostname, port } = new URL(h.base);
    const socket = connect(Number(port), hostname);
    const chunks: Buffer[] = [];
    let failure = '';
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('error', (error) => {
      failure = error.message;
    });
    const closed = new Promise((resolve) => socket.once('close', resolve));
    socket.write(
      `PUT /v1/boards/links/${linkId}/posts/1/files/0 HTTP/1.1\r\nHost: x\r\n` +
        `Connection: close\r\nAuthorization: Bearer ${BOARDS}\r\n` +
        `X-Filename: v.mp4\r\nContent-Type: video/mp4\r\nContent-Length: ${24 * MIB}\r\n\r\n`,
    );
    // In steps, so the answer is ready long before the last byte is sent.
    for (let sent = 0; sent < 24 && !socket.destroyed; sent++) {
      socket.write(Buffer.alloc(MIB));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await closed;
    expect(failure).toBe('');
    const answer = Buffer.concat(chunks).toString();
    expect(answer).toContain('HTTP/1.1 413');
    expect(answer).toContain(`"limitBytes":${20 * MIB}`);
  });

  it('splits only after a refusal and remembers it for a day', async () => {
    const linkId = await attached();
    const before = shown().length;
    h.discord.refuseOver = 25 * MIB;
    const sizes = [10 * MIB, 10 * MIB, 10 * MIB];
    const sends = () => h.discord.ops('send').length;
    let calls = sends();
    const sent = await send(linkId, await upload(linkId, 1, sizes));
    expect(sent.status).toBe(201);
    expect(sent.body.messages).toHaveLength(2);
    expect(sends() - calls).toBe(3); // refused, then two parts
    expect(shown().slice(before)).toEqual([
      ['', ['part1.mp4', 'part2.mp4']],
      ['', ['part3.mp4']],
    ]);
    calls = sends();
    await send(linkId, await upload(linkId, 2, sizes, { text: 'again' }));
    expect(sends() - calls).toBe(2); // known: split at once
    delete h.discord.refuseOver;
    calls = sends();
    await send(linkId, await upload(linkId, 3, [10 * MIB, 10 * MIB]));
    expect(sends() - calls).toBe(1); // smaller totals are not affected
    h.clock.now += 25 * 60 * 60 * 1000;
    calls = sends();
    await send(linkId, await upload(linkId, 4, sizes));
    expect(sends() - calls).toBe(1);
  });

  it('replaces a file Discord refuses alone with a warning, not with silence', async () => {
    const linkId = await attached();
    const before = shown().length;
    h.discord.refuseOver = 1500;
    const sent = await send(
      linkId,
      await upload(linkId, 1, [1000, 2000, 1000], { text: 'three' }),
    );
    expect(sent.status).toBe(201);
    expect(shown().slice(before)).toEqual([
      ['**Implementor #2**\nthree', ['part1.mp4']],
      [
        "⚠ part2.mp4 (0.1 MB) is larger than Discord accepts, so it isn't shown here.",
        [],
      ],
      ['', ['part3.mp4']],
    ]);
  });

  it('never posts twice when the answer of Discord is lost', async () => {
    const linkId = await attached();
    const before = shown().length;
    for (const forgetNonces of [false, true]) {
      h.discord.forgetNonces = forgetNonces;
      const seq = forgetNonces ? 2 : 1;
      h.discord.loseAnswers = 1;
      const first = await send(linkId, await upload(linkId, seq, [5, 6]));
      expect(first.status).toBe(502);
      const again = await send(linkId, await upload(linkId, seq, [5, 6]));
      expect(again.status).toBe(201);
      expect(shown().slice(before)).toHaveLength(seq);
      expect(again.body.messages[0].id).toBe(
        [...h.discord.messageStore.keys()].at(-1),
      );
    }
    // Nothing was posted: the repeat does it.
    h.discord.loseSends = 1;
    const body = await upload(linkId, 3, [7]);
    expect((await send(linkId, body)).status).toBe(502);
    expect((await send(linkId, body)).status).toBe(201);
    expect(shown().slice(before)).toHaveLength(3);
  });

  it('does not repeat the messages sent before a failure in the middle', async () => {
    const linkId = await attached();
    const before = shown().length;
    const text = 'x'.repeat(4500); // equal chunks in one post
    h.discord.failSendAfter = h.discord.ops('send').length + 2;
    expect((await send(linkId, post(1, { text }))).status).toBe(502);
    delete h.discord.failSendAfter;
    expect((await send(linkId, post(1, { text }))).status).toBe(201);
    const all = shown().slice(before);
    expect(all).toHaveLength(3);
    expect(
      all.map(([content]) => (content as string).replace(/[^x]/g, '')).join(''),
    ).toBe(text);
  });

  it('gives up on an upload that never gets an answer, but not on the post', async () => {
    const linkId = await attached();
    const before = shown().length;
    const body = await upload(linkId, 1, [8, 9], { text: 'clips' });
    h.discord.loseSends = 4;
    for (let i = 0; i < 4; i += 1)
      expect((await send(linkId, body)).status).toBe(502);
    h.clock.now += 11 * 60 * 1000;
    expect((await send(linkId, body)).status).toBe(201);
    expect(shown().slice(before)).toEqual([
      [
        '**Implementor #2**\nclips\n' +
          "⚠ part1.mp4 (0.1 MB) couldn't be uploaded to Discord, so it isn't shown here.\n" +
          "⚠ part2.mp4 (0.1 MB) couldn't be uploaded to Discord, so it isn't shown here.",
        [],
      ],
    ]);
  });
});

describe('A9 harness', () => {
  it('refuses to start with DISCORD_TOKEN set', async () => {
    await expect(
      startHarness({ port: 0, env: { DISCORD_TOKEN: 'x' }, log: () => {} }),
    ).rejects.toThrow(/DISCORD_TOKEN/);
  });

  it('runs an attach → confirm → message → image round trip offline', async () => {
    const harness = await startHarness({ port: 0, env: {}, log: () => {} });
    const call = async (
      method: string,
      path: string,
      body?: unknown,
      token?: string,
    ) => {
      const response = await fetch(`${harness.url}${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          'content-type': 'application/json',
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return {
        status: response.status,
        body: (await response.json()) as Record<string, any>,
      };
    };
    try {
      expect(
        (
          await call(
            'PUT',
            `/v1/boards/clients/${CLIENT_A}`,
            {
              name: 'Manager',
              boards: [
                {
                  teamId: TEAM,
                  teamName: 'Game',
                  boardId: BOARD,
                  boardName: 'Gameplay',
                },
              ],
            },
            'harness-token',
          )
        ).status,
      ).toBe(200);
      const attach = await call('POST', '/harness/attach', {
        channelId: 'c1',
        ref: BOARD,
      });
      expect(attach.body).toMatchObject({ ok: true, status: 'pending' });
      expect(attach.body.reply).toMatch(
        /^Attaching Minah board \*\*Gameplay\*\*/,
      );
      await call(
        'POST',
        `/v1/boards/links/${attach.body.linkId}/confirm`,
        {},
        'harness-token',
      );
      const png = Buffer.from('89504e47', 'hex').toString('base64');
      const sent = await call('POST', '/harness/message', {
        channelId: 'c1',
        content: 'hello',
        attachments: [
          { filename: 'a.png', contentType: 'image/png', data: png },
        ],
      });
      expect(sent.body).toMatchObject({
        ok: true,
        consumed: true,
        replies: [],
      });
      const events = await call(
        'GET',
        `/v1/boards/clients/${CLIENT_A}/events`,
        undefined,
        'harness-token',
      );
      const event = events.body.events.find(
        (e: { cursor: number }) => e.cursor === sent.body.eventCursor,
      );
      expect(event.data.attachments[0]).toMatchObject({
        stored: true,
        storeError: null,
      });
      const attachmentId = event.data.attachments[0].id as string;
      await call('POST', '/harness/expire-cdn', { attachmentId });
      const fetched = await fetch(
        `${harness.url}${event.data.attachments[0].fetchPath}`,
        { headers: { authorization: 'Bearer harness-token' } },
      );
      expect(Buffer.from(await fetched.arrayBuffer()).toString('hex')).toBe(
        '89504e47',
      );
      const other = await call('POST', '/harness/message', {
        channelId: 'c1',
        content: 'x',
        author: 'other',
      });
      expect(other.body).toMatchObject({
        consumed: true,
        eventCursor: null,
        replies: [RESTRICTED_REPLY],
      });
      const channel = await call('GET', '/harness/channel/c1');
      expect(
        channel.body.messages.find(
          (m: { id: string }) => m.id === sent.body.messageId,
        ),
      ).toMatchObject({
        fromFelicity: false,
        attachments: [{ filename: 'a.png', contentType: 'image/png', size: 4 }],
      });
      expect((await call('GET', '/harness/channel/nope')).body).toEqual({
        channelId: 'nope',
        messages: [],
      });
      expect(
        (await call('POST', '/harness/detach', { channelId: 'c1' })).body
          .replies[0],
      ).toMatch(/^-# Detached from Minah board/);
      expect(
        (await call('POST', '/harness/delete-channel', { channelId: 'c1' }))
          .body,
      ).toEqual({ ok: true });
    } finally {
      await harness.close();
    }
  });
});
