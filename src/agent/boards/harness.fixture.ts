import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MinahBoards } from '../../discord/minah-boards.js';
import type { BoardIncomingMessage } from '../../discord/minah-boards.js';
import { ChatService } from '../chats.js';
import { channelUrl } from '../discord.js';
import type { MessageInfo } from '../discord.js';
import { FakeDiscord } from '../fake-discord.fixture.js';
import { OWNER_ID } from '../owner.js';
import { Pacer } from '../pacer.js';
import { createRoutes } from '../routes.js';
import { closeServer, createAgentServer, listen } from '../server.js';
import { AgentStore } from '../store.js';
import { TypingLeases } from '../typing.js';
import { BoardFiles } from './files.js';
import { createBoardRoutes } from './routes.js';
import { BoardService } from './service.js';
import { BoardStore } from './store.js';

/**
 * A9: offline dev harness for Minah's smoke tests. Board routes + store on 127.0.0.1 with a
 * temp data dir and the fake Discord; `/harness/*` control routes (no auth) act as the
 * owner in fake channels. It never talks to Discord and refuses to start with a token.
 */

export const HARNESS_PORT = 27499;
export const HARNESS_BOARDS_TOKEN = 'harness-token';
export const HARNESS_AGENT_TOKEN = 'harness-agent';
export const HARNESS_GUILD = 'g1';
const OTHER_USER = {
  id: '300000000000000099',
  username: 'someone',
  displayName: 'Someone',
};
const OWNER = { id: OWNER_ID, username: 'owner', displayName: 'Owner' };

export interface Harness {
  url: string;
  dataDir: string;
  discord: FakeDiscord;
  boards: BoardService;
  close(): Promise<void>;
}

const sha256 = (value: string | Buffer) =>
  createHash('sha256').update(value).digest();

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function readJson(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024 * 1024) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new HttpError(400, 'body must be a JSON object');
}

function json(response: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  response
    .writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
    })
    .end(text);
}

function str(body: Record<string, unknown>, key: string, required = true) {
  const value = body[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || !value)
    throw new HttpError(400, `${key} must be a non-empty string`);
  return value;
}

function channelIdOf(body: Record<string, unknown>): string {
  const channelId = str(body, 'channelId')!;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(channelId))
    throw new HttpError(400, 'channelId must be 1-64 of [A-Za-z0-9_-]');
  return channelId;
}

export async function startHarness(
  options: {
    port?: number;
    env?: NodeJS.ProcessEnv;
    log?: (line: string) => void;
  } = {},
): Promise<Harness> {
  const env = options.env ?? process.env;
  // Q7: only DISCORD_TOKEN matters; the token-hash variables are ignored.
  if ((env.DISCORD_TOKEN ?? '').trim())
    throw new Error(
      'Refusing to start the boards harness: DISCORD_TOKEN is set. The harness never talks to Discord; unset it.',
    );
  const log = options.log ?? ((line: string) => console.log(line));
  const dataDir = await mkdtemp(join(tmpdir(), 'felicity-boards-harness-'));
  const store = new AgentStore(join(dataDir, 'agent.sqlite'));
  const boardStore = new BoardStore(store.handle);
  const discord = new FakeDiscord();
  discord.guildList.push({
    id: HARNESS_GUILD,
    name: 'Harness guild',
    memberCount: 2,
    iconUrl: null,
  });
  const pacer = new Pacer();
  const typing = new TypingLeases((channelId) =>
    pacer.run(channelId, () => discord.typing(channelId), 'typing'),
  );
  const quiet = {
    warn: (details: object, message: string) =>
      log(`warn: ${message} ${JSON.stringify(details)}`),
  };
  const chats = new ChatService({
    store,
    discord,
    pacer,
    typing,
    logger: quiet,
  });
  const controller = new AbortController();
  const cdn = new Map<
    string,
    { data: Buffer; contentType: string; expired: boolean }
  >();

  let handle: (request: IncomingMessage, response: ServerResponse) => void = (
    _request,
    response,
  ) => json(response, 503, { error: 'starting' });
  const server: Server = createServer((request, response) =>
    handle(request, response),
  );
  await listen(server, options.port ?? HARNESS_PORT, '127.0.0.1');
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;

  const boards = new BoardService({
    store: boardStore,
    discord,
    pacer,
    files: new BoardFiles(join(dataDir, 'board-files'), boardStore),
    downloadOrigins: [origin],
    logger: quiet,
  });
  await boards.start();
  const gate = new MinahBoards(boards);
  const agentServer = createAgentServer({
    router: createRoutes({ discord, chats, store, pacer, typing, boards }),
    boardsRouter: createBoardRoutes({ boards }),
    tokenSha256: sha256(HARNESS_AGENT_TOKEN),
    boardsTokenSha256: sha256(HARNESS_BOARDS_TOKEN),
    logger: {
      debug: (details: { method?: string; route?: string; status?: number }) =>
        log(`api ${details.method} ${details.route} -> ${details.status}`),
      warn: () => {},
      error: (details: object) => log(`api error ${JSON.stringify(details)}`),
    } as never,
    signal: controller.signal,
  });

  const ensureChannel = (channelId: string) => {
    if (!discord.channels.has(channelId))
      discord.channels.set(channelId, {
        ...discord.makeChannel(channelId, `harness-${channelId}`, 'text'),
        guildId: HARNESS_GUILD,
        guildName: 'Harness guild',
        url: channelUrl(HARNESS_GUILD, channelId),
      });
  };

  const incoming = (message: MessageInfo): BoardIncomingMessage => ({
    id: message.id,
    channelId: message.channelId,
    guildId: message.guildId,
    automated: false,
    content: message.content,
    cleanContent: message.content,
    author: {
      id: message.author.id,
      username: message.author.username,
      displayName: message.author.displayName,
    },
    attachments: message.attachments,
    replyToMessageId: message.replyTo?.messageId ?? null,
    url: message.url,
    attachableChannel: true,
  });

  const repliesTo = (messageId: string) =>
    [...discord.messageStore.values()]
      .filter((message) => message.replyTo?.messageId === messageId)
      .map((message) => message.content);

  const postAsUser = async (
    channelId: string,
    content: string,
    extra: {
      author?: 'owner' | 'other';
      attachments?: MessageInfo['attachments'];
      replyTo?: string | null;
    } = {},
  ) => {
    ensureChannel(channelId);
    const message = discord.addUserMessage(channelId, {
      content,
      author: extra.author === 'other' ? OTHER_USER : OWNER,
      ...(extra.attachments ? { attachments: extra.attachments } : {}),
      ...(extra.replyTo ? { replyTo: extra.replyTo } : {}),
    });
    const handled = await gate.handleMessage(incoming(message));
    return { message, handled, replies: repliesTo(message.id) };
  };

  const harnessRoute = async (
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
  ) => {
    const method = request.method ?? 'GET';
    const cdnMatch = /^\/harness\/cdn\/([^/]+)\/[^/]+$/.exec(path);
    if (method === 'GET' && cdnMatch) {
      const file = cdn.get(decodeURIComponent(cdnMatch[1]!));
      if (!file || file.expired) {
        log(`cdn GET ${path} -> 404`);
        return json(response, 404, { error: 'not found' });
      }
      log(`cdn GET ${path} -> 200 (${file.data.length} bytes)`);
      response
        .writeHead(200, {
          'content-type': file.contentType,
          'content-length': file.data.length,
        })
        .end(file.data);
      return;
    }
    const channelMatch = /^\/harness\/channel\/([^/]+)$/.exec(path);
    if (method === 'GET' && channelMatch) {
      const channelId = decodeURIComponent(channelMatch[1]!);
      const messages = [...discord.messageStore.values()]
        .filter((message) => message.channelId === channelId)
        .map((message) => ({
          id: message.id,
          content: message.content,
          author: {
            id: message.author.id,
            username: message.author.username,
            displayName: message.author.displayName,
          },
          fromFelicity: message.fromFelicity,
          replyTo: message.replyTo?.messageId ?? null,
          url: message.url,
          reactions: message.reactions
            .filter((reaction) => reaction.me)
            .map((reaction) => ({ emoji: reaction.emoji, me: true })),
          attachments: discord.files.get(message.id) ?? [],
        }));
      return json(response, 200, { channelId, messages });
    }
    if (method !== 'POST') throw new HttpError(404, 'unknown harness route');
    const body = await readJson(request);
    switch (path) {
      case '/harness/attach': {
        const channelId = channelIdOf(body);
        const ref = str(body, 'ref')!;
        const count = body.count;
        if (count !== undefined && !Number.isInteger(count))
          throw new HttpError(400, 'count must be an integer');
        const { message, replies } = await postAsUser(
          channelId,
          `!minah board attach ${ref}${count === undefined ? '' : ` ${String(count)}`}`,
        );
        const link = boardStore.liveLinkForChannel(channelId);
        const created = link?.sourceMessageId === message.id ? link : undefined;
        log(
          `attach #${channelId} ${ref} -> ${created ? created.linkId : 'none'}: ${replies[0] ?? ''}`,
        );
        return json(response, 200, {
          ok: true,
          linkId: created?.linkId ?? null,
          status: created ? 'pending' : 'none',
          reply: replies[0] ?? '',
        });
      }
      // How the fake Discord treats uploads (limits, refusals, lost answers).
      case '/harness/discord': {
        if (typeof body.uploadLimitBytes === 'number')
          discord.uploadLimitBytes = body.uploadLimitBytes;
        if (typeof body.refuseOver === 'number')
          discord.refuseOver = body.refuseOver;
        if (body.refuseOver === null) delete discord.refuseOver;
        if (typeof body.loseSends === 'number')
          discord.loseSends = body.loseSends;
        if (typeof body.loseAnswers === 'number')
          discord.loseAnswers = body.loseAnswers;
        return json(response, 200, { ok: true });
      }
      case '/harness/message': {
        const channelId = channelIdOf(body);
        const content = typeof body.content === 'string' ? body.content : '';
        const author = body.author === 'other' ? 'other' : 'owner';
        const replyTo = str(body, 'replyTo', false);
        const attachments: MessageInfo['attachments'] = [];
        const uploaded: {
          filename: string;
          contentType: string;
          size: number;
          sha256: string;
        }[] = [];
        if (body.attachments !== undefined) {
          if (!Array.isArray(body.attachments) || body.attachments.length > 10)
            throw new HttpError(400, 'attachments must be an array of ≤ 10');
          for (const raw of body.attachments as Record<string, unknown>[]) {
            const filename = str(raw, 'filename')!;
            const contentType =
              typeof raw.contentType === 'string' ? raw.contentType : null;
            const id = discord.id();
            let url: string;
            let size: number;
            if (typeof raw.data === 'string') {
              const data = Buffer.from(raw.data, 'base64');
              cdn.set(id, {
                data,
                contentType: contentType ?? 'application/octet-stream',
                expired: false,
              });
              url = `${origin}/harness/cdn/${id}/${encodeURIComponent(filename)}`;
              size = data.length;
              uploaded.push({
                filename,
                contentType: contentType ?? 'application/octet-stream',
                size,
                sha256: createHash('sha256').update(data).digest('hex'),
              });
            } else {
              url = str(raw, 'url')!;
              size = typeof raw.size === 'number' ? raw.size : 0;
              uploaded.push({
                filename,
                contentType: contentType ?? 'application/octet-stream',
                size,
                sha256: '',
              });
            }
            attachments.push({ id, filename, url, contentType, size });
          }
        }
        const { message, handled, replies } = await postAsUser(
          channelId,
          content,
          {
            author,
            ...(attachments.length ? { attachments } : {}),
            ...(replyTo ? { replyTo } : {}),
          },
        );
        if (uploaded.length) discord.files.set(message.id, uploaded);
        log(
          `message #${channelId} ${message.id} (${author}) consumed=${handled.consumed} event=${handled.eventCursor ?? 'none'}`,
        );
        return json(response, 200, {
          ok: true,
          messageId: message.id,
          consumed: handled.consumed,
          eventCursor: handled.eventCursor,
          replies,
        });
      }
      case '/harness/detach': {
        const channelId = channelIdOf(body);
        const { replies } = await postAsUser(channelId, '!minah board detach');
        log(`detach #${channelId}: ${replies.join(' | ')}`);
        return json(response, 200, { ok: true, replies });
      }
      case '/harness/delete-channel': {
        const channelId = channelIdOf(body);
        await gate.channelDeleted(channelId);
        discord.channels.delete(channelId);
        log(`delete-channel #${channelId}`);
        return json(response, 200, { ok: true });
      }
      case '/harness/expire-cdn': {
        const attachmentId = str(body, 'attachmentId')!;
        const file = cdn.get(attachmentId);
        if (file) file.expired = true;
        log(`expire-cdn ${attachmentId}${file ? '' : ' (unknown)'}`);
        return json(response, 200, { ok: true });
      }
    }
    throw new HttpError(404, 'unknown harness route');
  };

  handle = (request, response) => {
    const path = new URL(request.url ?? '/', origin).pathname;
    if (path !== '/harness' && !path.startsWith('/harness/')) {
      agentServer.emit('request', request, response);
      return;
    }
    harnessRoute(request, response, path).catch((error: unknown) => {
      if (error instanceof HttpError)
        json(response, error.status, { ok: false, error: error.message });
      else {
        log(
          `harness error: ${error instanceof Error ? error.message : String(error)}`,
        );
        json(response, 500, { ok: false, error: 'internal' });
      }
    });
  };

  log(
    `Minah boards harness on ${origin} (boards token "${HARNESS_BOARDS_TOKEN}", agent token "${HARNESS_AGENT_TOKEN}", data ${dataDir})`,
  );
  return {
    url: origin,
    dataDir,
    discord,
    boards,
    async close() {
      controller.abort();
      boards.stop();
      typing.close();
      pacer.close();
      await closeServer(server);
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}
