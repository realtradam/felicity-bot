import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type {
  AgentDiscord,
  ChannelInfo,
  MessageInfo,
  OutgoingFile,
  SentMessage,
  ChannelProbe,
} from '../discord.js';
import { UploadTooLargeError, channelUrl } from '../discord.js';
import { ApiError, notFound } from '../http.js';
import type { Pacer } from '../pacer.js';
import { splitMessage } from '../split.js';
import { MAX_ATTACH_COUNT } from './commands.js';
import {
  DISCORD_CDN_ORIGINS,
  DISCORD_REQUEST_BYTES,
  DISCORD_MESSAGE_FILES,
  MAX_FILES_PER_POST,
  MAX_IMAGE_BYTES,
  MAX_STAGED_BYTES,
  downloadImage,
  imageType,
} from './files.js';
import type { BoardFiles, StoreError } from './files.js';
import { parseBoardRef, qualifiedRef } from './refs.js';
import { fileWarning, renderPost } from './render.js';
import type { MirrorPost } from './render.js';
import type {
  BoardAuthor,
  BoardClientRecord,
  BoardCloseReason,
  BoardDirectoryEntry,
  BoardEventKind,
  BoardEventRecord,
  BoardEventResult,
  BoardLinkRecord,
  BoardStatus,
  BoardStore,
} from './store.js';
import * as text from './text.js';

export const BRIDGE_ONLINE_MS = 35_000;
export const MAX_POLL_WAIT_MS = 25_000;
export const DIRECTORY_FRESH_MS = 30 * 24 * 60 * 60 * 1000;
export const EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const POST_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const LINK_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const NOTICE_RETENTION_MS = 24 * 60 * 60 * 1000;
export const REJECT_NOTICE_MS = 10 * 60 * 1000;
export const MAX_DIRECTORY_BOARDS = 2000;
export const STAGED_RETENTION_MS = 24 * 60 * 60 * 1000;
/** How long a message size Discord refused in a server is not tried there again. */
export const REFUSAL_MEMORY_MS = 24 * 60 * 60 * 1000;
/** An upload without any answer from Discord is given up after this many tries and time. */
export const MAX_UNKNOWN_SENDS = 3;
export const UNKNOWN_SENDS_MS = 10 * 60 * 1000;
/** Inbound files never claimed by an event (crash mid-forward) are dropped after this. */
export const UNCLAIMED_FILE_MS = 60 * 60 * 1000;

/** A1/A4.2: the channel kinds a board may be attached to. */
export const ATTACHABLE_KINDS = ['text', 'announcement', 'voice', 'thread'];

export interface ApiClient {
  clientId: string;
  name: string;
  online: boolean;
  lastPollAt: string | null;
  directoryAt: string | null;
  boards: number;
  activeLinks: number;
  pendingLinks: number;
  pendingEvents: number;
}

export interface ApiLink {
  linkId: string;
  clientId: string;
  clientName: string;
  teamId: string;
  boardId: string;
  teamName: string;
  boardName: string;
  guildId: string;
  guildName: string;
  channelId: string;
  channelName: string;
  url: string;
  status: BoardStatus;
  autoMode: 'notify' | 'all' | 'none';
  attachedBy: BoardAuthor;
  count: number;
  lastSeq: number;
  closeReason: BoardCloseReason | null;
  createdAt: string;
  activatedAt: string | null;
  closedAt: string | null;
}

export interface ApiEvent {
  cursor: number;
  kind: BoardEventKind;
  createdAt: string;
  clientId: string;
  linkId: string;
  guildId: string;
  channelId: string;
  sourceMessageId: string | null;
  data: Record<string, unknown>;
}

/** IMG-A: a `board.message` attachment as Minah sees it. */
export interface EventAttachment {
  id: string;
  filename: string;
  url: string;
  contentType: string | null;
  size: number;
  isImage: boolean;
  stored: boolean;
  storeError: StoreError | null;
  fetchPath: string | null;
}

export interface ForwardedBoardMessage {
  id: string;
  author: BoardAuthor;
  content: string;
  attachments: {
    id: string;
    filename: string;
    url: string;
    contentType: string | null;
    size: number;
  }[];
  replyToMessageId: string | null;
  url: string;
}

export type PostBody = MirrorPost;

export interface ResultBody {
  status: 'posted' | 'rejected';
  seq?: number | undefined;
  reason?: 'link_inactive' | 'board_missing' | 'invalid' | 'error' | undefined;
  detail?: string | undefined;
}

export interface BoardServiceOptions {
  store: BoardStore;
  discord: AgentDiscord;
  pacer: Pacer;
  logger: {
    warn: (details: object, message: string) => void;
    info?: (details: object, message: string) => void;
  };
  /** IMG-A image storage; without it no attachment is stored (`download_failed`). */
  files?: BoardFiles;
  /** Download implementation (tests, harness). */
  fetch?: typeof fetch;
  /** Origins images may be downloaded from (default: Discord's CDN hosts). */
  downloadOrigins?: string[];
  now?: () => number;
}

const iso = (value: number | null) =>
  value === null ? null : new Date(value).toISOString();

/**
 * The Minah message-board bridge (docs/agent-api.md §8): Discord commands and forwarding,
 * the per-client event feed, mirrored board posts and pruning. All Discord writes go
 * through the shared channel pacer.
 */
export class BoardService {
  private readonly store: BoardStore;
  private readonly discord: AgentDiscord;
  private readonly pacer: Pacer;
  private readonly logger: BoardServiceOptions['logger'];
  private readonly now: () => number;
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly postChains = new Map<string, Promise<unknown>>();
  private readonly pollers = new Map<string, number>();
  private readonly files: BoardFiles | undefined;
  private readonly fetch: typeof fetch;
  private readonly downloadOrigins: string[];
  /** Set while `start` is running: wall-clock time of the next hourly prune. */
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: BoardServiceOptions) {
    this.store = options.store;
    this.discord = options.discord;
    this.pacer = options.pacer;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.files = options.files;
    this.fetch = options.fetch ?? fetch;
    this.downloadOrigins = options.downloadOrigins ?? DISCORD_CDN_ORIGINS;
  }

  // ---- presence and serialisation -----------------------------------------

  online(clientId: string): boolean {
    const client = this.store.client(clientId);
    if (!client) return false;
    return (
      client.polling ||
      (client.lastPollAt !== null &&
        this.now() - client.lastPollAt <= BRIDGE_ONLINE_MS)
    );
  }

  clientName(clientId: string): string {
    return this.store.client(clientId)?.name ?? clientId;
  }

  apiClient(client: BoardClientRecord): ApiClient {
    const links = this.store.links({
      clientId: client.clientId,
      statuses: ['pending', 'active'],
    });
    return {
      clientId: client.clientId,
      name: client.name,
      online: this.online(client.clientId),
      lastPollAt: iso(client.lastPollAt),
      directoryAt: iso(client.directoryAt),
      boards: this.store.directorySize(client.clientId),
      activeLinks: links.filter((link) => link.status === 'active').length,
      pendingLinks: links.filter((link) => link.status === 'pending').length,
      pendingEvents: this.store.pendingEventsForClient(client.clientId),
    };
  }

  /** Q1: prefer the live cached names, write changes back, else the stored ones. */
  private withLiveNames(link: BoardLinkRecord): BoardLinkRecord {
    let guildName: string | null = null;
    let channelName: string | null = null;
    try {
      guildName =
        this.discord.guilds().find((guild) => guild.id === link.guildId)
          ?.name ?? null;
    } catch {
      /* Discord not ready: fall back to the stored names. */
    }
    try {
      channelName =
        this.discord
          .cachedChannels()
          .find((channel) => channel.id === link.channelId)?.name ?? null;
    } catch {
      /* as above */
    }
    const next = {
      ...link,
      guildName: guildName ?? link.guildName,
      channelName: channelName ?? link.channelName,
    };
    if (
      next.guildName !== link.guildName ||
      next.channelName !== link.channelName
    )
      this.store.setLinkChannelNames(
        link.linkId,
        next.guildName,
        next.channelName,
      );
    return next;
  }

  apiLink(record: BoardLinkRecord): ApiLink {
    const link = this.withLiveNames(record);
    return {
      linkId: link.linkId,
      clientId: link.clientId,
      clientName: this.clientName(link.clientId),
      teamId: link.teamId,
      boardId: link.boardId,
      teamName: link.teamName,
      boardName: link.boardName,
      guildId: link.guildId,
      guildName: link.guildName,
      channelId: link.channelId,
      channelName: link.channelName,
      url: channelUrl(link.guildId, link.channelId),
      status: link.status,
      autoMode: link.autoMode,
      attachedBy: link.attachedBy,
      count: link.count,
      lastSeq: link.lastSeq,
      closeReason: link.closeReason,
      createdAt: new Date(link.createdAt).toISOString(),
      activatedAt: iso(link.activatedAt),
      closedAt: iso(link.closedAt),
    };
  }

  apiEvent(event: BoardEventRecord): ApiEvent {
    return {
      cursor: event.cursor,
      kind: event.kind,
      createdAt: new Date(event.createdAt).toISOString(),
      clientId: event.clientId,
      linkId: event.linkId,
      guildId: event.guildId,
      channelId: event.channelId,
      sourceMessageId: event.sourceMessageId,
      data: event.data,
    };
  }

  health() {
    return {
      enabled: true,
      clients: this.store.clients().length,
      clientsOnline: this.store
        .clients()
        .filter((client) => this.online(client.clientId)).length,
      activeLinks: this.store.countLiveLinks('active'),
    };
  }

  // ---- Discord plumbing ----------------------------------------------------

  private appendEvent(
    link: BoardLinkRecord,
    kind: BoardEventKind,
    data: Record<string, unknown>,
    options: { sourceMessageId?: string | null; clock?: boolean } = {},
  ): BoardEventRecord {
    const event = this.store.appendEvent({
      clientId: link.clientId,
      linkId: link.linkId,
      kind,
      guildId: link.guildId,
      channelId: link.channelId,
      sourceMessageId:
        options.sourceMessageId === undefined
          ? link.sourceMessageId
          : options.sourceMessageId,
      data,
      ...(options.clock ? { clock: true } : {}),
      createdAt: this.now(),
    });
    this.wake(link.clientId);
    return event;
  }

  private wake(clientId: string): void {
    for (const wake of [...(this.waiters.get(clientId) ?? [])]) wake();
  }

  /** Paced Discord post; failures are logged, never thrown (replies are best effort). */
  private async post(
    channelId: string,
    content: string,
    replyTo?: string,
  ): Promise<SentMessage | undefined> {
    try {
      return await this.pacer.run(channelId, () =>
        this.discord.send(
          channelId,
          content,
          replyTo
            ? { replyTo, suppressEmbeds: false }
            : { suppressEmbeds: false },
        ),
      );
    } catch (error) {
      this.logger.warn(
        { errorType: error instanceof Error ? error.name : 'UnknownError' },
        'Minah board Discord message failed',
      );
      return undefined;
    }
  }

  private async react(
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<void> {
    try {
      await this.pacer.run(channelId, () =>
        this.discord.react(channelId, messageId, emoji),
      );
    } catch (error) {
      this.logger.warn(
        { errorType: error instanceof Error ? error.name : 'UnknownError' },
        'Minah board reaction failed',
      );
    }
  }

  private async unreact(
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<void> {
    try {
      await this.pacer.run(channelId, () =>
        this.discord.unreact(channelId, messageId, emoji),
      );
    } catch (error) {
      this.logger.warn(
        { errorType: error instanceof Error ? error.name : 'UnknownError' },
        'Minah board reaction removal failed',
      );
    }
  }

  channelInfo(channelId: string): Promise<ChannelInfo> {
    return this.discord.channel(channelId);
  }

  /** Reply as a reply to `messageId` (paced, no mentions); failures are only logged. */
  async reply(
    channelId: string,
    messageId: string,
    content: string,
  ): Promise<void> {
    await this.post(channelId, content, messageId);
  }

  liveLinkForChannel(channelId: string): BoardLinkRecord | undefined {
    return this.store.liveLinkForChannel(channelId);
  }

  // ---- A2.1 … A2.4: commands ----------------------------------------------

  /** A2.1 attach. Always replies; creates the link only when every check passed. */
  async attach(
    context: { info: ChannelInfo; messageId: string; author: BoardAuthor },
    rawRef: string,
    count: number,
  ): Promise<void> {
    const { info } = context;
    const channelId = info.id;
    if (!ATTACHABLE_KINDS.includes(info.type)) {
      await this.post(channelId, text.ATTACH_BAD_CHANNEL, context.messageId);
      return;
    }
    if (!info.canRead || !info.canSend) {
      await this.post(
        channelId,
        text.ATTACH_MISSING_PERMISSIONS,
        context.messageId,
      );
      return;
    }
    const existing = this.store.liveLinkForChannel(channelId);
    if (existing) {
      await this.post(
        channelId,
        text.attachAlreadyAttached(
          existing.boardName,
          this.clientName(existing.clientId),
        ),
        context.messageId,
      );
      return;
    }
    const ref = parseBoardRef(rawRef);
    const rows = ref
      ? this.store.searchDirectory(ref, this.now() - DIRECTORY_FRESH_MS)
      : [];
    const first = rows[0];
    if (!ref || !first) {
      await this.post(
        channelId,
        text.attachNoBoard(ref ? ref.ref : rawRef.trim()),
        context.messageId,
      );
      return;
    }
    if (rows.length > 1) {
      await this.post(
        channelId,
        text.attachAmbiguous(
          ref.ref,
          rows.map((row) => ({
            qualified: qualifiedRef(row),
            boardName: row.boardName,
            teamName: row.teamName,
            clientName: row.clientName,
          })),
        ),
        context.messageId,
      );
      return;
    }
    const taken = this.store.liveLinkForBoard(
      first.clientId,
      first.teamId,
      first.boardId,
    );
    if (taken) {
      await this.post(
        channelId,
        text.attachBoardTaken(
          first.boardName,
          channelUrl(taken.guildId, taken.channelId),
        ),
        context.messageId,
      );
      return;
    }
    const client = this.store.client(first.clientId);
    const offline = !this.online(first.clientId);
    const link = this.store.createLink({
      linkId: `l_${randomHex(8)}`,
      clientId: first.clientId,
      teamId: first.teamId,
      boardId: first.boardId,
      teamName: first.teamName,
      boardName: first.boardName,
      guildId: info.guildId,
      channelId: info.id,
      guildName: info.guildName,
      channelName: info.name,
      status: 'pending',
      autoMode: 'notify',
      attachedBy: context.author,
      sourceMessageId: context.messageId,
      pendingReplyId: null,
      count: Math.min(Math.max(count, 0), MAX_ATTACH_COUNT),
      lastSeq: 0,
      closeReason: null,
      createdAt: this.now(),
      activatedAt: null,
      closedAt: null,
    });
    this.appendEvent(link, 'link.attach', {
      author: context.author,
      link: this.apiLink(link),
      count: link.count,
    });
    const reply = await this.post(
      channelId,
      text.attachPending(
        first.boardName,
        first.teamName,
        client?.name ?? first.clientName,
        offline,
      ),
      context.messageId,
    );
    if (reply) this.store.setPendingReply(link.linkId, reply.id);
  }

  /** A2.2 detach. */
  async detach(context: {
    channelId: string;
    messageId: string;
    author: BoardAuthor;
  }): Promise<void> {
    const link = this.store.liveLinkForChannel(context.channelId);
    if (!link) {
      await this.post(
        context.channelId,
        text.NOT_ATTACHED_SHORT,
        context.messageId,
      );
      return;
    }
    if (!this.store.closeLink(link.linkId, 'detached', 'command', this.now()))
      return;
    const updated = this.store.link(link.linkId)!;
    this.appendEvent(updated, 'link.detached', {
      reason: 'command',
      author: context.author,
      link: this.apiLink(updated),
    });
    await this.post(
      context.channelId,
      text.detachDone(link.boardName),
      context.messageId,
    );
  }

  /** A2.3 status. */
  async status(context: {
    channelId: string;
    messageId: string;
  }): Promise<void> {
    const link = this.store.liveLinkForChannel(context.channelId);
    if (!link) {
      await this.post(context.channelId, text.NOT_ATTACHED, context.messageId);
      return;
    }
    const client = this.store.client(link.clientId);
    await this.post(
      context.channelId,
      text.statusText({
        boardName: link.boardName,
        teamName: link.teamName,
        clientName: client?.name ?? link.clientId,
        status: link.status === 'active' ? 'active' : 'pending',
        online: this.online(link.clientId),
        lastPollAt: client?.lastPollAt ?? null,
        autoMode: link.autoMode,
        waiting: this.store.unackedMessages(link.linkId),
      }),
      context.messageId,
    );
  }

  /** A2.4 auto mode. */
  async setAuto(
    context: { channelId: string; messageId: string; author: BoardAuthor },
    mode: 'notify' | 'all' | 'none',
  ): Promise<void> {
    const link = this.store.liveLinkForChannel(context.channelId);
    if (!link) {
      await this.post(
        context.channelId,
        text.NOT_ATTACHED_SHORT,
        context.messageId,
      );
      return;
    }
    this.store.setAutoMode(link.linkId, mode);
    const updated = this.store.link(link.linkId)!;
    this.appendEvent(updated, 'link.updated', {
      author: context.author,
      link: this.apiLink(updated),
    });
    await this.post(context.channelId, text.autoDone(mode), context.messageId);
  }

  // ---- A3: Discord → Minah ------------------------------------------------

  /**
   * A3 + IMG-A: emit one owner message as `board.message`. Serialised per link so event
   * order is message order even while images download. Resolves to the event cursor
   * (null when the message was ignored).
   */
  forward(
    link: BoardLinkRecord,
    message: ForwardedBoardMessage,
  ): Promise<number | null> {
    return this.serialise(`forward:${link.linkId}`, () =>
      this.forwardNow(link, message),
    );
  }

  private async forwardNow(
    link: BoardLinkRecord,
    message: ForwardedBoardMessage,
  ): Promise<number | null> {
    const content = message.content.slice(0, 4000);
    if (!content.trim() && !message.attachments.length) return null;
    const replyToSeq = message.replyToMessageId
      ? this.store.seqForMessage(message.replyToMessageId, link.linkId)
      : null;
    const folder = randomUUID();
    const attachments: EventAttachment[] = [];
    const stored: string[] = [];
    for (const attachment of message.attachments.slice(0, MAX_FILES_PER_POST)) {
      const result = await this.storeInbound(folder, attachment);
      if (result.path) stored.push(result.path);
      attachments.push({
        id: attachment.id,
        filename: attachment.filename,
        url: attachment.url,
        contentType: attachment.contentType,
        size: attachment.size,
        isImage: imageType(attachment.contentType) !== undefined,
        stored: Boolean(result.path),
        storeError: result.error,
        fetchPath: null,
      });
    }
    const delayed = !this.online(link.clientId);
    const event = this.store.appendEventWithFiles(
      {
        clientId: link.clientId,
        linkId: link.linkId,
        kind: 'board.message',
        guildId: link.guildId,
        channelId: link.channelId,
        sourceMessageId: message.id,
        data: {},
        ...(delayed ? { clock: true } : {}),
        createdAt: this.now(),
      },
      (cursor) => ({
        author: message.author,
        content,
        attachments: attachments.map((attachment) => ({
          ...attachment,
          fetchPath: attachment.stored
            ? `/v1/boards/clients/${encodeURIComponent(link.clientId)}/events/${cursor}/attachments/${attachment.id}`
            : null,
        })),
        replyToMessageId: message.replyToMessageId,
        replyToSeq,
        url: message.url,
        delayed,
      }),
      stored,
    );
    this.wake(link.clientId);
    if (delayed) await this.react(link.channelId, message.id, '🕓');
    return event.cursor;
  }

  /** IMG-A: download one image attachment into `in/<folder>/<id>` (never throws). */
  private async storeInbound(
    folder: string,
    attachment: ForwardedBoardMessage['attachments'][number],
  ): Promise<{ path?: string; error: StoreError | null }> {
    const mime = imageType(attachment.contentType);
    if (!mime) return { error: 'not_image' };
    if (attachment.size > MAX_IMAGE_BYTES) return { error: 'too_large' };
    if (!this.files || !/^\d{1,20}$/.test(attachment.id))
      return { error: 'download_failed' };
    let origin: string;
    try {
      origin = new URL(attachment.url).origin;
    } catch {
      return { error: 'download_failed' };
    }
    if (!this.downloadOrigins.includes(origin))
      return { error: 'download_failed' };
    if (!this.files.hasRoom(attachment.size)) return { error: 'storage_full' };
    const download = await downloadImage(
      this.fetch,
      attachment.url,
      MAX_IMAGE_BYTES,
    );
    if (!download.ok) return { error: download.error };
    if (!this.files.hasRoom(download.data.length))
      return { error: 'storage_full' };
    const path = `in/${folder}/${attachment.id}`;
    try {
      await this.files.write(path, download.data);
      this.store.putFile({
        path,
        direction: 'in',
        eventCursor: null,
        linkId: null,
        seq: null,
        fileKey: attachment.id,
        name: attachment.filename,
        mime,
        size: download.data.length,
        createdAt: this.now(),
      });
    } catch (error) {
      this.logger.warn(
        { errorType: error instanceof Error ? error.name : 'UnknownError' },
        'Minah board image could not be stored',
      );
      return { error: 'download_failed' };
    }
    return { path, error: null };
  }

  /** IMG-A: a stored inbound image of one of this client's events. */
  async inboundAttachment(
    clientId: string,
    cursor: number,
    attachmentId: string,
  ): Promise<{ data: Buffer; mime: string; name: string }> {
    const event = this.store.event(cursor);
    if (!event || event.clientId !== clientId || !this.files)
      throw notFound('Attachment not found');
    const file = this.store.inboundFile(cursor, attachmentId);
    if (!file) throw notFound('Attachment not found');
    try {
      return {
        data: await this.files.read(file.path),
        mime: file.mime,
        name: file.name,
      };
    } catch {
      throw notFound('Attachment not found');
    }
  }

  /** IMG-A: stage one image or video for post `seq`, streamed from a raw PUT. */
  async stageFile(
    linkId: string,
    seq: number,
    index: number,
    input: { mime: string; name: string; size: number; stream: Readable },
  ): Promise<
    { replayed: true } | { index: number; size: number; sha256: string }
  > {
    // A repeated PUT while the same post is being sent must not replace files in use.
    await this.postChains.get(`post:${linkId}`)?.catch(() => {});
    const link = this.store.link(linkId);
    if (!link) throw notFound('Link not found');
    if (link.status !== 'active')
      throw new ApiError(409, 'link_inactive', 'The link is not active', {
        link: this.apiLink(link),
      });
    if (seq <= link.lastSeq) return { replayed: true };
    if (!this.files)
      throw new ApiError(507, 'storage_full', 'Board file storage is off');
    if (!input.size) throw new ApiError(400, 'invalid_request', 'Empty file');
    // Refused from Content-Length, before the body is read; Minah names the limit.
    const limitBytes = Math.min(
      this.discord.uploadLimit(link.guildId),
      MAX_STAGED_BYTES,
    );
    if (input.size > limitBytes)
      throw new ApiError(
        413,
        'payload_too_large',
        `File over ${limitBytes / 1024 / 1024} MiB, Discord's upload limit in this server`,
        { limitBytes },
      );
    const path = `out/${linkId}/${seq}/${index}`;
    const previous = this.store.file(path);
    if (!this.files.hasRoom(input.size, previous?.size ?? 0))
      throw new ApiError(507, 'storage_full', 'Board file storage is full');
    let digest: string;
    try {
      digest = await this.files.receive(path, input.stream, input.size);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOSPC' || code === 'EDQUOT')
        throw new ApiError(
          507,
          'storage_full',
          'No disk space for board files',
        );
      throw error;
    }
    this.store.putFile({
      path,
      direction: 'out',
      eventCursor: null,
      linkId,
      seq,
      fileKey: String(index),
      name: input.name,
      mime: input.mime,
      size: input.size,
      createdAt: this.now(),
    });
    return { index, size: input.size, sha256: digest };
  }

  // ---- A4.1: clients and directory ---------------------------------------

  putDirectory(
    clientId: string,
    name: string,
    boards: BoardDirectoryEntry[],
  ): ApiClient {
    const client = this.store.putDirectory(
      clientId,
      name,
      boards.slice(0, MAX_DIRECTORY_BOARDS),
      this.now(),
    );
    return this.apiClient(client);
  }

  listClients(): ApiClient[] {
    return this.store.clients().map((client) => this.apiClient(client));
  }

  // ---- A4.2: links --------------------------------------------------------

  listLinks(filter: { clientId?: string; statuses: BoardStatus[] }): ApiLink[] {
    return this.store.links(filter).map((link) => this.apiLink(link));
  }

  link(linkId: string): ApiLink {
    const link = this.store.link(linkId);
    if (!link) throw notFound('Link not found');
    return this.apiLink(link);
  }

  /** Minah confirms an attach: pending → active, names updated, one reply. */
  async confirm(
    linkId: string,
    body: { teamName?: string | undefined; boardName?: string | undefined },
  ): Promise<ApiLink> {
    const link = this.store.link(linkId);
    if (!link) throw notFound('Link not found');
    if (link.status === 'active') return this.apiLink(link);
    if (link.status !== 'pending')
      throw new ApiError(409, 'link_closed', 'The link is closed');
    const teamName = body.teamName ?? link.teamName;
    const boardName = body.boardName ?? link.boardName;
    this.store.setLinkNames(linkId, teamName, boardName);
    this.store.activateLink(linkId, this.now());
    const updated = this.store.link(linkId)!;
    await this.post(
      updated.channelId,
      text.confirmed({
        boardName,
        teamName,
        clientName: this.clientName(updated.clientId),
        autoMode: updated.autoMode,
      }),
      updated.sourceMessageId,
    );
    return this.apiLink(updated);
  }

  /** Minah rejects an attach: pending → rejected, one reply. */
  async reject(
    linkId: string,
    body: { reason: 'board_missing' | 'error'; detail?: string | undefined },
  ): Promise<{ link: ApiLink; replied: boolean }> {
    const link = this.store.link(linkId);
    if (!link) throw notFound('Link not found');
    if (link.status === 'rejected')
      return { link: this.apiLink(link), replied: false };
    if (link.status !== 'pending')
      throw new ApiError(409, 'link_active', 'The link is already active');
    this.store.closeLink(linkId, 'rejected', 'rejected', this.now());
    const updated = this.store.link(linkId)!;
    const clientName = this.clientName(updated.clientId);
    const content =
      body.reason === 'board_missing'
        ? text.rejectedMissing(updated.boardId, clientName)
        : text.rejectedError(clientName, body.detail ?? '');
    const replied = Boolean(
      await this.post(updated.channelId, content, updated.sourceMessageId),
    );
    return { link: this.apiLink(updated), replied };
  }

  /** Minah ends a link (no event: Felicity already closed it). */
  async minahDetach(
    linkId: string,
    body: {
      reason: 'board_deleted' | 'team_deleted' | 'minah';
      detail?: string | undefined;
    },
  ): Promise<ApiLink> {
    const link = this.store.link(linkId);
    if (!link) throw notFound('Link not found');
    const closed = this.store.closeLink(
      linkId,
      'detached',
      body.reason,
      this.now(),
    );
    const updated = this.store.link(linkId)!;
    if (closed) {
      const content =
        body.reason === 'board_deleted'
          ? text.detachedByBoardDelete
          : body.reason === 'team_deleted'
            ? text.detachedByTeamDelete
            : text.detachedByMinah(body.detail);
      await this.post(updated.channelId, content);
    }
    return this.apiLink(updated);
  }

  // ---- A4.2: mirrored posts ----------------------------------------------

  async mirrorPost(
    linkId: string,
    post: PostBody,
  ): Promise<{ messages: { id: string; url: string }[]; replayed: boolean }> {
    const link = this.store.link(linkId);
    if (!link) throw notFound('Link not found');
    if (link.status !== 'active')
      throw new ApiError(409, 'link_inactive', 'The link is not active', {
        link: this.apiLink(link),
      });
    return this.serialise(`post:${linkId}`, async () => {
      const current = this.store.link(linkId)!;
      if (current.status !== 'active')
        throw new ApiError(409, 'link_inactive', 'The link is not active', {
          link: this.apiLink(current),
        });
      if (post.seq <= current.lastSeq)
        return {
          messages: this.store
            .postMessages(linkId, post.seq)
            .map((id) => ({ id, url: messageUrl(current, id) })),
          replayed: true,
        };
      const files = await this.stagedForPost(current, post);
      const chunks = splitMessage(renderPost(post));
      const groups = this.planPost(current.guildId, chunks, files);
      const seen = new Map<string, number>();
      const messages: { id: string; url: string }[] = [];
      try {
        await this.discord.assertCan(current.channelId, 'send');
        this.pacer.assertCapacity(current.channelId, groups.length);
        for (const group of groups)
          messages.push(
            ...(await this.deliver(current, post.seq, group, seen)),
          );
      } catch (error) {
        if (
          error instanceof ApiError &&
          (error.status === 404 || error.status === 403)
        )
          await this.channelFailure(current, error);
        throw error;
      }
      this.store.recordPost(linkId, post.seq, messages, this.now());
      if (this.files)
        await this.files.remove(
          this.store.stagedFiles(linkId, post.seq).map((file) => file.path),
        );
      return { messages, replayed: false };
    });
  }

  /**
   * All files of a post go into one message. Discord documents 25 MiB per request, but
   * only a refusal counts: after one, totals from that size on are split for a day.
   */
  private planPost(
    guildId: string,
    chunks: string[],
    files: OutgoingFile[],
  ): MessageGroup[] {
    const refused = this.store.refusedBytes(
      guildId,
      this.now() - REFUSAL_MEMORY_MS,
    );
    return planMessages(
      chunks,
      files,
      refused !== undefined && totalBytes(files) >= refused
        ? splitBudget(refused)
        : Infinity,
    );
  }

  /**
   * Send one message of a post, exactly once. The nonce is derived from the content, so a
   * repeat after a crash or an unknown outcome is recognised: by the stored message id, by
   * the message found in the channel, or by Discord itself (`enforce_nonce`). A message
   * Discord refuses for its size is split; a file it refuses alone becomes a warning line.
   */
  private async deliver(
    link: BoardLinkRecord,
    seq: number,
    group: MessageGroup,
    seen: Map<string, number>,
  ): Promise<SentMessage[]> {
    const nonce = messageNonce(link.linkId, seq, group, seen);
    const bytes = totalBytes(group.files);
    const known = this.store.send(nonce);
    if (known?.messageId)
      return [{ id: known.messageId, url: known.url ?? '' }];
    if (known) {
      const found = await this.findSent(link, group, known.startedAt);
      if (found) {
        this.store.finishSend(nonce, found);
        return [found];
      }
      if (
        group.files.length &&
        known.tries >= MAX_UNKNOWN_SENDS &&
        this.now() - known.startedAt >= UNKNOWN_SENDS_MS
      ) {
        this.logger.warn(
          { linkId: link.linkId, seq, files: group.files.length, bytes },
          'Discord upload kept failing; sending the files separately or as notes',
        );
        return this.deliverParts(link, seq, group, 'failed', seen);
      }
    }
    this.store.beginSend(nonce, link.linkId, seq, this.now());
    const started = Date.now();
    const report = (answer: Record<string, unknown>) => ({
      linkId: link.linkId,
      seq,
      files: group.files.length,
      bytes,
      durationMs: Date.now() - started,
      ...answer,
    });
    try {
      const sent = await this.pacer.run(link.channelId, () =>
        this.discord.send(link.channelId, group.content, {
          suppressEmbeds: false,
          nonce,
          ...(group.files.length ? { files: group.files } : {}),
        }),
      );
      this.store.finishSend(nonce, sent);
      if (group.files.length)
        this.logger.info?.(report({}), 'Discord accepted a board upload');
      return [sent];
    } catch (error) {
      if (error instanceof UploadTooLargeError && group.files.length) {
        this.store.forgetSend(nonce);
        this.logger.warn(
          report({
            scope: error.scope,
            status: error.discordStatus,
            code: error.discordCode,
          }),
          'Discord refused a board upload as too large',
        );
        if (error.scope === 'request' && group.files.length > 1)
          this.store.setRefusedBytes(link.guildId, bytes, this.now());
        return this.deliverParts(link, seq, group, error.scope, seen);
      }
      if (error instanceof ApiError) {
        // A definite answer: nothing was posted.
        this.store.forgetSend(nonce);
        throw error;
      }
      this.logger.warn(
        report({
          errorType: error instanceof Error ? error.name : 'UnknownError',
        }),
        'Unknown outcome of a board message',
      );
      throw new ApiError(
        502,
        'discord_error',
        'No answer from Discord; the post is checked and repeated',
      );
    }
  }

  /** The files of `group` in smaller messages, or as warning lines when that can't help. */
  private async deliverParts(
    link: BoardLinkRecord,
    seq: number,
    group: MessageGroup,
    why: 'file' | 'request' | 'failed',
    seen: Map<string, number>,
  ): Promise<SentMessage[]> {
    const bytes = totalBytes(group.files);
    let parts: MessageGroup[];
    if (
      group.files.length === 1 ||
      (why === 'failed' && bytes <= DISCORD_REQUEST_BYTES)
    ) {
      const lines = group.files.map((file) =>
        fileWarning(file, why === 'failed'),
      );
      parts = splitMessage(
        [...(group.content ? [group.content] : []), ...lines].join('\n'),
      ).map((content) => ({ content, files: [] }));
    } else
      parts = planMessages(
        [group.content],
        group.files,
        why === 'file' ? 0 : splitBudget(bytes),
      );
    const sent: SentMessage[] = [];
    for (const part of parts)
      sent.push(...(await this.deliver(link, seq, part, seen)));
    return sent;
  }

  /** The message of an earlier attempt whose outcome was never learned. */
  private async findSent(
    link: BoardLinkRecord,
    group: MessageGroup,
    startedAt: number,
  ): Promise<SentMessage | undefined> {
    const sizes = group.files.map((file) => file.size).join();
    let recent: MessageInfo[];
    try {
      recent = await this.discord.messages(link.channelId, { limit: 50 });
    } catch {
      // The nonce still protects a repeat within a few minutes.
      return undefined;
    }
    const match = recent.find(
      (message) =>
        message.fromFelicity &&
        Date.parse(message.timestamp) >= startedAt - 60_000 &&
        message.content.trim() === group.content.trim() &&
        message.attachments.map((file) => file.size).join() === sizes &&
        this.store.seqForMessage(message.id, link.linkId) === null,
    );
    return match && { id: match.id, url: match.url };
  }

  /**
   * A6 / I3: a send failed with 404 or 403. Only a channel Discord reports as
   * gone (10003 Unknown Channel, 10004 Unknown Guild) detaches; lost access keeps
   * the link active and answers 403 so Minah retries later.
   */
  private async channelFailure(
    link: BoardLinkRecord,
    error: ApiError,
  ): Promise<never> {
    let probe: ChannelProbe;
    try {
      probe = await this.discord.probeChannel(link.channelId);
    } catch {
      probe = { state: 'unknown' };
    }
    if (probe.state === 'deleted') {
      await this.closeAndEmit(
        link,
        probe.thread ? 'thread_deleted' : 'channel_deleted',
      );
      throw notFound('Channel not found (deleted)');
    }
    if (probe.state === 'unknown')
      throw new ApiError(
        502,
        'discord_error',
        'Discord failed while checking the channel; the link stays active',
      );
    if (probe.state === 'forbidden' || error.status === 404)
      throw new ApiError(
        403,
        'missing_permissions',
        `Felicity can't see or post in #${link.channelName}; the link stays active`,
      );
    throw error;
  }

  /** IMG-A: load the staged images a post references (400 when one is missing). */
  private async stagedForPost(
    link: BoardLinkRecord,
    post: PostBody,
  ): Promise<OutgoingFile[]> {
    const wanted = post.files ?? [];
    if (!wanted.length) return [];
    const staged = new Map(
      this.store
        .stagedFiles(link.linkId, post.seq)
        .map((file) => [file.fileKey, file]),
    );
    const files: OutgoingFile[] = [];
    for (const file of wanted) {
      const row = staged.get(String(file.index));
      if (!row || row.size !== file.size || !this.files)
        throw new ApiError(
          400,
          'invalid_request',
          `file ${file.index} is not staged`,
        );
      files.push({
        name: file.name,
        path: this.files.fullPath(row.path),
        size: row.size,
        contentType: row.mime,
      });
    }
    return files;
  }

  private serialise<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.postChains.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    this.postChains.set(key, next);
    void next
      .catch(() => {})
      .finally(() => {
        if (this.postChains.get(key) === next) this.postChains.delete(key);
      });
    return next;
  }

  // ---- A4.3: event feed ---------------------------------------------------

  ensureClient(clientId: string): BoardClientRecord {
    return this.store.ensureClient(clientId, clientId, this.now());
  }

  client(clientId: string): BoardClientRecord | undefined {
    return this.store.client(clientId);
  }

  /** Long-poll one client's feed and mark that client online (same semantics as §5.4). */
  async pollEvents(
    clientId: string,
    options: {
      after?: number;
      waitMs: number;
      limit: number;
      signal: AbortSignal;
    },
  ): Promise<{ events: ApiEvent[]; nextCursor: number; ackedCursor: number }> {
    const client = this.ensureClient(clientId);
    const from = options.after ?? client.ackedCursor;
    this.pollers.set(clientId, (this.pollers.get(clientId) ?? 0) + 1);
    this.store.setPolling(clientId, true, this.now());
    try {
      let events = this.store.clientEvents(clientId, from, options.limit);
      if (!events.length && options.waitMs > 0) {
        await this.waitForEvent(clientId, options.waitMs, options.signal);
        events = options.signal.aborted
          ? []
          : this.store.clientEvents(clientId, from, options.limit);
      }
      return {
        events: events.map((event) => this.apiEvent(event)),
        nextCursor: events.length ? events[events.length - 1]!.cursor : from,
        ackedCursor: this.store.client(clientId)!.ackedCursor,
      };
    } finally {
      const left = (this.pollers.get(clientId) ?? 1) - 1;
      if (left > 0) this.pollers.set(clientId, left);
      else this.pollers.delete(clientId);
      this.store.setPolling(clientId, left > 0, this.now());
    }
  }

  private waitForEvent(
    clientId: string,
    waitMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      let set = this.waiters.get(clientId);
      if (!set) {
        set = new Set();
        this.waiters.set(clientId, set);
      }
      const waiters = set;
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        if (!waiters.size && this.waiters.get(clientId) === waiters)
          this.waiters.delete(clientId);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(waitMs, MAX_POLL_WAIT_MS));
      waiters.add(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  /** Monotonic per client; clears 🕓 on acked pending messages. */
  async ackEvents(clientId: string, cursor: number): Promise<number> {
    this.ensureClient(clientId);
    if (cursor > this.store.newestClientCursor(clientId))
      throw new ApiError(
        400,
        'invalid_request',
        'cursor is beyond the newest event',
      );
    const acked = this.store.ackClient(clientId, cursor);
    for (const event of this.store.clockedAcked(clientId, acked))
      await this.clearClock(event);
    return acked;
  }

  private async clearClock(event: BoardEventRecord): Promise<void> {
    if (event.sourceMessageId)
      await this.unreact(event.channelId, event.sourceMessageId, '🕓');
    this.store.setClock(event.cursor, false);
  }

  /** A4.3 result: posted (board post created) or rejected. First result wins. */
  async eventResult(
    clientId: string,
    cursor: number,
    body: ResultBody,
  ): Promise<BoardEventResult> {
    const event = this.store.event(cursor);
    if (!event || event.clientId !== clientId)
      throw notFound('Event not found');
    if (event.kind !== 'board.message')
      throw new ApiError(409, 'wrong_event_kind', 'Not a board.message event');
    if (event.result) return event.result;
    if (body.status === 'posted') {
      const seq = body.seq ?? 0;
      const result: BoardEventResult = { status: 'posted', seq };
      this.store.setResult(cursor, result);
      if (event.sourceMessageId)
        this.store.recordMessageMap(
          event.sourceMessageId,
          event.linkId,
          seq,
          this.now(),
        );
      if (event.clock) await this.clearClock(event);
      return result;
    }
    const reason = body.reason ?? 'error';
    const result: BoardEventResult = {
      status: 'rejected',
      reason,
      ...(body.detail ? { detail: body.detail } : {}),
    };
    this.store.setResult(cursor, result);
    if (event.clock) await this.clearClock(event);
    if (event.sourceMessageId)
      await this.react(event.channelId, event.sourceMessageId, '❌');
    if (reason !== 'link_inactive' && event.sourceMessageId) {
      if (
        this.store.claimNotice(
          `boardreject:${event.linkId}`,
          REJECT_NOTICE_MS,
          this.now(),
        )
      ) {
        const content =
          reason === 'board_missing'
            ? text.notPostedMissing
            : text.notPostedOther(body.detail);
        await this.post(event.channelId, content, event.sourceMessageId);
      }
    }
    return result;
  }

  // ---- A6 / A7: lifecycle and pruning ------------------------------------

  private async closeAndEmit(
    link: BoardLinkRecord,
    reason: Extract<
      BoardCloseReason,
      'channel_deleted' | 'thread_deleted' | 'guild_removed' | 'client_gone'
    >,
  ): Promise<void> {
    if (!this.store.closeLink(link.linkId, 'detached', reason, this.now()))
      return;
    const updated = this.store.link(link.linkId)!;
    this.appendEvent(updated, 'link.detached', {
      reason,
      link: this.apiLink(updated),
    });
  }

  async channelDeleted(channelId: string): Promise<void> {
    for (const link of this.store.linksWhere('channel_id', channelId))
      await this.closeAndEmit(link, 'channel_deleted');
  }

  async threadDeleted(threadId: string): Promise<void> {
    for (const link of this.store.linksWhere('channel_id', threadId))
      await this.closeAndEmit(link, 'thread_deleted');
  }

  async guildRemoved(guildId: string): Promise<void> {
    for (const link of this.store.linksWhere('guild_id', guildId))
      await this.closeAndEmit(link, 'guild_removed');
  }

  /** A7: one prune pass. Startup and hourly. */
  async prune(now = this.now()): Promise<void> {
    this.store.deleteAckedBefore(now - EVENT_RETENTION_MS);
    for (const event of this.store.expiredUnacked(
      'board.message',
      now - EVENT_RETENTION_MS,
    )) {
      // Q6: no result is persisted; an event that already has one goes quietly.
      if (!event.result) {
        if (event.clock && event.sourceMessageId)
          await this.unreact(event.channelId, event.sourceMessageId, '🕓');
        if (event.sourceMessageId)
          await this.react(event.channelId, event.sourceMessageId, '❌');
      }
      this.store.deleteEvent(event.cursor);
    }
    for (const event of this.store.expiredUnacked(
      'link.attach',
      now - EVENT_RETENTION_MS,
    )) {
      const link = this.store.link(event.linkId);
      if (
        link?.status === 'pending' &&
        this.store.closeLink(link.linkId, 'rejected', 'timeout', now)
      )
        await this.post(
          link.channelId,
          text.attachTimedOut(this.clientName(link.clientId)),
        );
      this.store.deleteEvent(event.cursor);
    }
    for (const client of this.store.staleClients(now - DIRECTORY_FRESH_MS)) {
      for (const link of this.store.linksWhere('client_id', client.clientId)) {
        const live = link.status === 'pending' || link.status === 'active';
        await this.closeAndEmit(link, 'client_gone');
        if (live)
          await this.post(link.channelId, text.detachedClientGone(client.name));
      }
      this.store.deleteClient(client.clientId);
    }
    this.store.deleteOldPosts(now - POST_RETENTION_MS);
    this.store.deleteClosedLinks(now - LINK_RETENTION_MS);
    this.store.deleteNotices(now - NOTICE_RETENTION_MS);
    this.store.deleteOldSends(now - EVENT_RETENTION_MS);
    await this.pruneFiles(now, false);
  }

  /** IMG-A: files of deleted events, stale or already sent staged files. */
  private async pruneFiles(now: number, startup: boolean): Promise<void> {
    if (!this.files) return;
    try {
      if (startup) await this.files.sweepOrphans();
      await this.files.remove(
        this.store
          .prunableFiles(
            now - STAGED_RETENTION_MS,
            startup ? now + 1 : now - UNCLAIMED_FILE_MS,
          )
          .map((file) => file.path),
      );
    } catch (error) {
      this.logger.warn(
        { errorType: error instanceof Error ? error.name : 'UnknownError' },
        'Minah board file pruning failed',
      );
    }
  }

  // ---- lifecycle -----------------------------------------------------------

  /** Startup: reset presence, sweep orphan files, prune; then hourly. */
  async start(): Promise<void> {
    this.store.resetPolling();
    await this.pruneFiles(this.now(), true);
    this.prunePass();
    this.timer = setInterval(() => this.prunePass(), 60 * 60 * 1000);
    this.timer.unref();
  }

  /** A background prune; a failure (e.g. SQLITE_FULL) is logged, never unhandled. */
  private prunePass(): void {
    this.prune().catch((error: unknown) =>
      this.logger.warn(
        { errorType: error instanceof Error ? error.name : 'UnknownError' },
        'Minah board prune failed',
      ),
    );
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const set of this.waiters.values())
      for (const wake of [...set]) wake();
    this.waiters.clear();
  }
}

export interface MessageGroup {
  content: string;
  files: OutgoingFile[];
}

/**
 * IMG-A: text chunks as split; the files ride on the last chunk while its budget allows
 * (≤ 10 files, ≤ `budget` bytes), the rest go into extra file-only messages, greedy in
 * order. A file larger than the budget goes alone.
 */
export function planMessages(
  chunks: string[],
  files: OutgoingFile[],
  budget = Infinity,
): MessageGroup[] {
  const groups: MessageGroup[] = chunks.map((content) => ({
    content,
    files: [],
  }));
  if (!groups.length) groups.push({ content: '', files: [] });
  let current = groups[groups.length - 1]!;
  let bytes = 0;
  for (const file of files) {
    if (
      current.files.length >= DISCORD_MESSAGE_FILES ||
      (current.files.length > 0 && bytes + file.size > budget)
    ) {
      current = { content: '', files: [] };
      groups.push(current);
      bytes = 0;
    }
    current.files.push(file);
    bytes += file.size;
  }
  return groups;
}

function totalBytes(files: OutgoingFile[]): number {
  return files.reduce((sum, file) => sum + file.size, 0);
}

/** Largest message to try after Discord refused one of `refused` bytes. */
function splitBudget(refused: number): number {
  return Math.min(DISCORD_REQUEST_BYTES, refused - 1);
}

/**
 * At most 25 characters; equal for the same message of the same post, however the post is
 * split. `seen` tells identical messages within one post apart.
 */
function messageNonce(
  linkId: string,
  seq: number,
  group: MessageGroup,
  seen: Map<string, number>,
): string {
  const key = JSON.stringify([
    linkId,
    seq,
    group.content,
    group.files.map((file) => [file.path, file.name, file.size]),
  ]);
  const nth = seen.get(key) ?? 0;
  seen.set(key, nth + 1);
  return createHash('sha256')
    .update(`${nth}:${key}`)
    .digest('base64url')
    .slice(0, 24);
}

function messageUrl(link: BoardLinkRecord, messageId: string): string {
  return `${channelUrl(link.guildId, link.channelId)}/${messageId}`;
}

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}
