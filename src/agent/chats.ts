import { escapeMarkdown } from 'discord.js';
import { ApiError, notFound } from './http.js';
import type { AgentDiscord } from './discord.js';
import { channelUrl } from './discord.js';
import { OFFLINE_REPLY, isOwner } from './owner.js';
import type { Pacer } from './pacer.js';
import type {
  AgentStore,
  ChatRecord,
  ChatStatus,
  CloseReason,
  NewEvent,
  StoredEvent,
} from './store.js';
import type { TypingLeases } from './typing.js';

export const BRIDGE_ONLINE_MS = 35_000;
export const MAX_POLL_WAIT_MS = 25_000;
export const DEFAULT_REPLAY = 20;
export const MAX_REPLAY = 300;

export interface Author {
  id: string;
  username: string;
  displayName: string;
  isOwner: boolean;
}

export interface ForwardedAttachment {
  id: string;
  filename: string;
  url: string;
  contentType: string | null;
  size: number;
  isImage: boolean;
}

export interface Logger {
  warn: (details: object, message: string) => void;
}

const PROMPTS: Record<CloseReason, string> = {
  command:
    '-# Relay stopped. The Dispatch conversation is still open. React ❌ to delete this thread.',
  conversation_closed:
    '-# Relay disconnected: the conversation was closed in Dispatch. React ❌ to delete this thread.',
  conversation_unavailable:
    '-# Relay disconnected: the conversation is no longer available in Dispatch. React ❌ to delete this thread.',
  other: '-# Relay disconnected. React ❌ to delete this thread.',
  thread_deleted: '',
  channel_deleted: '',
  guild_removed: '',
};

/** Single-line, length-capped, markdown-escaped text from another system. */
function clean(value: string, max: number) {
  const line = value.replace(/\s+/g, ' ').trim();
  return escapeMarkdown(
    line.length > max ? `${line.slice(0, max - 1)}…` : line,
  );
}

export function headerText(chat: {
  conversationId: string;
  model: string | null;
  cwd: string | null;
}) {
  return `-# Dispatch chat · ${clean(chat.conversationId.slice(0, 8), 8)} · ${clean(chat.model ?? 'unknown model', 200)} · cwd ${clean(chat.cwd ?? 'unknown', 300)} · restricted to owner`;
}

export function threadName(title: string | null, conversationId: string) {
  const name = (title ?? '').replace(/\s+/g, ' ').trim();
  const fallback = `Dispatch ${conversationId.slice(0, 8)}`;
  const chosen = name || fallback;
  return chosen.length > 100 ? `${chosen.slice(0, 99)}…` : chosen;
}

export function toApiChat(
  chat: ChatRecord,
  participants: { id: string; addedAt: number }[],
) {
  return {
    threadId: chat.threadId,
    guildId: chat.guildId,
    parentChannelId: chat.parentChannelId,
    status: chat.status,
    conversationId: chat.conversationId,
    title: chat.title,
    model: chat.model,
    cwd: chat.cwd,
    headerMessageId: chat.headerMessageId,
    deletePromptMessageId: chat.deletePromptMessageId,
    participants: participants.map((participant) => ({
      id: participant.id,
      addedAt: new Date(participant.addedAt).toISOString(),
    })),
    closeReason: chat.closeReason,
    url: channelUrl(chat.guildId, chat.threadId),
    createdAt: new Date(chat.createdAt).toISOString(),
    closedAt: chat.closedAt ? new Date(chat.closedAt).toISOString() : null,
  };
}

export function toApiEvent(event: StoredEvent) {
  return {
    cursor: event.cursor,
    kind: event.kind,
    createdAt: new Date(event.createdAt).toISOString(),
    guildId: event.guildId,
    channelId: event.channelId,
    threadId: event.threadId,
    conversationId: event.conversationId,
    sourceMessageId: event.sourceMessageId,
    data: event.data,
  };
}

export type RejectReason =
  'offline' | 'not_found' | 'ambiguous' | 'unavailable' | 'error';

export interface RejectBody {
  reason: RejectReason;
  detail?: string | undefined;
  candidates?: { id: string; title?: string | null | undefined }[] | undefined;
}

export function rejectText(body: RejectBody, ref: string | undefined) {
  const shownRef = `\`${(ref ?? 'that conversation').replace(/`/g, '')}\``;
  switch (body.reason) {
    case 'offline':
      return OFFLINE_REPLY;
    case 'not_found':
      return `No Dispatch conversation matches ${shownRef}.`;
    case 'ambiguous': {
      const lines = (body.candidates ?? [])
        .slice(0, 10)
        .map(
          (candidate) =>
            `- \`${candidate.id.replace(/`/g, '').slice(0, 64)}\`${candidate.title ? ` ${clean(candidate.title, 80)}` : ''}`,
        );
      return [`${shownRef} matches several conversations:`, ...lines].join(
        '\n',
      );
    }
    case 'unavailable':
      return "That conversation can't be loaded in Dispatch.";
    case 'error':
      return `Dispatch couldn't handle that: ${clean(body.detail ?? 'unknown error', 300)}`;
  }
}

export interface ChatServiceOptions {
  store: AgentStore;
  discord: AgentDiscord;
  pacer: Pacer;
  typing: TypingLeases;
  logger: Logger;
  now?: () => number;
}

/**
 * The chat registry and bridge feed (§3.6). Discord-side handlers call the `request*`/`close`
 * methods; the REST routes call `poll`/`bind`/`reject`/`disconnect`.
 */
export class ChatService {
  private readonly store: AgentStore;
  private readonly discord: AgentDiscord;
  private readonly pacer: Pacer;
  readonly typing: TypingLeases;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly waiters = new Set<() => void>();
  private activePolls = 0;
  private lastPoll: number;
  private bindLock: Promise<unknown> = Promise.resolve();

  constructor(options: ChatServiceOptions) {
    this.store = options.store;
    this.discord = options.discord;
    this.pacer = options.pacer;
    this.typing = options.typing;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.lastPoll = this.store.lastPollAt();
  }

  // ---- bridge presence -----------------------------------------------------

  online(): boolean {
    return (
      this.activePolls > 0 || this.now() - this.lastPoll <= BRIDGE_ONLINE_MS
    );
  }

  private touch() {
    this.lastPoll = this.now();
    this.store.setLastPollAt(this.lastPoll);
  }

  // ---- Felicity-side Discord operations (paced) ----------------------------

  async post(channelId: string, content: string, replyTo?: string) {
    const sent = await this.pacer.run(channelId, () =>
      this.discord.send(channelId, content, { replyTo }),
    );
    this.typing.afterPost(channelId);
    return sent;
  }

  /** Reply to a Discord message; failures are logged, never thrown at callers. */
  async reply(channelId: string, messageId: string | null, content: string) {
    try {
      await this.post(channelId, content, messageId ?? undefined);
    } catch (error) {
      this.logger.warn(
        { errorType: error instanceof Error ? error.name : 'UnknownError' },
        'Dispatch chat reply failed',
      );
    }
  }

  // ---- registry ------------------------------------------------------------

  chat(threadId: string) {
    return this.store.chat(threadId);
  }

  apiChat(chat: ChatRecord) {
    return toApiChat(chat, this.store.participants(chat.threadId));
  }

  list(status: ChatStatus | 'all') {
    return this.store.chats(status).map((chat) => this.apiChat(chat));
  }

  canParticipate(chat: ChatRecord, userId: string) {
    return isOwner(userId) || this.store.isParticipant(chat.threadId, userId);
  }

  participants(threadId: string) {
    return this.store.participants(threadId);
  }

  allow(threadId: string, userId: string, addedBy: string) {
    return this.store.addParticipant(threadId, userId, addedBy, this.now());
  }

  revoke(threadId: string, userId: string) {
    return this.store.removeParticipant(threadId, userId);
  }

  // ---- events --------------------------------------------------------------

  private append(event: Omit<NewEvent, 'createdAt'>) {
    const stored = this.store.appendEvent({ ...event, createdAt: this.now() });
    for (const wake of [...this.waiters]) wake();
    return stored;
  }

  requestOpen(input: {
    guildId: string;
    channelId: string;
    sourceMessageId: string;
    author: Author;
    conversationRef: string;
    requestedCount: number;
  }) {
    const count = Math.min(Math.max(input.requestedCount, 0), MAX_REPLAY);
    return this.append({
      kind: 'chat.open',
      guildId: input.guildId,
      channelId: input.channelId,
      threadId: null,
      conversationId: null,
      sourceMessageId: input.sourceMessageId,
      data: {
        author: input.author,
        conversationRef: input.conversationRef,
        count,
        requestedCount: input.requestedCount,
        clamped: count !== input.requestedCount,
      },
    });
  }

  forward(
    chat: ChatRecord,
    message: {
      id: string;
      author: Author;
      content: string;
      attachments: ForwardedAttachment[];
      replyTo: string | null;
    },
  ) {
    return this.append({
      kind: 'chat.message',
      guildId: chat.guildId,
      channelId: chat.threadId,
      threadId: chat.threadId,
      conversationId: chat.conversationId,
      sourceMessageId: message.id,
      data: {
        author: message.author,
        content: message.content,
        attachments: message.attachments,
        replyTo: message.replyTo,
      },
    });
  }

  requestStop(chat: ChatRecord, sourceMessageId: string, author: Author) {
    return this.append({
      kind: 'chat.stop',
      guildId: chat.guildId,
      channelId: chat.threadId,
      threadId: chat.threadId,
      conversationId: chat.conversationId,
      sourceMessageId,
      data: { author },
    });
  }

  async poll(
    after: number | undefined,
    waitMs: number,
    limit: number,
    signal: AbortSignal,
  ) {
    const from = after ?? this.store.ackedCursor();
    this.activePolls++;
    this.touch();
    try {
      let events = this.store.events(from, limit);
      if (!events.length && waitMs > 0) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            this.waiters.delete(done);
            signal.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, Math.min(waitMs, MAX_POLL_WAIT_MS));
          this.waiters.add(done);
          signal.addEventListener('abort', done, { once: true });
        });
        events = signal.aborted ? [] : this.store.events(from, limit);
      }
      return {
        events: events.map(toApiEvent),
        nextCursor: events.length ? events[events.length - 1]!.cursor : from,
        ackedCursor: this.store.ackedCursor(),
      };
    } finally {
      this.activePolls--;
      this.touch();
    }
  }

  ack(cursor: number) {
    if (cursor > this.store.latestCursor())
      throw new ApiError(
        400,
        'invalid_request',
        'cursor is beyond the newest event',
      );
    const acked = this.store.ack(cursor);
    this.store.prune(this.now());
    return acked;
  }

  private event(cursor: number) {
    const event = this.store.event(cursor);
    if (!event) throw notFound('Event not found');
    return event;
  }

  // ---- bind / reject -------------------------------------------------------

  bind(
    cursor: number,
    body: {
      conversationId: string;
      title?: string | undefined;
      model?: string | undefined;
      cwd?: string | undefined;
    },
  ) {
    // Serialized: D23 uniqueness and thread creation must not race.
    const run = this.bindLock.then(() => this.bindNow(cursor, body));
    this.bindLock = run.catch(() => {});
    return run;
  }

  private async bindNow(
    cursor: number,
    body: {
      conversationId: string;
      title?: string | undefined;
      model?: string | undefined;
      cwd?: string | undefined;
    },
  ): Promise<{ status: 200 | 201; chat: ChatRecord }> {
    const event = this.event(cursor);
    if (event.kind !== 'chat.open')
      throw new ApiError(409, 'wrong_event_kind', 'Not a chat.open event');
    if (event.resolution === 'bound') {
      const chat = this.store.chatByOpenCursor(cursor);
      if (chat) return { status: 200, chat };
    }
    if (event.resolution === 'rejected')
      throw new ApiError(409, 'event_resolved', 'Event was already rejected');
    const existing = this.store.openChatForConversation(body.conversationId);
    if (existing) {
      const alive = await this.discord.threadExists(existing.threadId);
      if (alive === false) {
        this.store.closeChat(existing.threadId, 'thread_deleted', this.now());
      } else {
        if (event.resolution !== 'already_open') {
          this.store.resolveEvent(cursor, 'already_open');
          await this.reply(
            event.channelId,
            event.sourceMessageId,
            `That conversation is already open here: ${channelUrl(existing.guildId, existing.threadId)}`,
          );
        }
        throw new ApiError(
          409,
          'already_open',
          'The conversation is already open in another thread',
          { chat: this.apiChat(existing) },
        );
      }
    }
    if (event.resolution === 'already_open')
      throw new ApiError(409, 'event_resolved', 'Event was already answered');

    let thread: { threadId: string };
    try {
      await this.discord.assertCan(event.channelId, 'thread');
      thread = await this.pacer.run(event.channelId, () =>
        this.discord.createThread(
          event.channelId,
          event.sourceMessageId,
          threadName(body.title ?? null, body.conversationId),
        ),
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        this.store.resolveEvent(cursor, 'rejected');
        await this.reply(
          event.channelId,
          event.sourceMessageId,
          "I can't open a chat thread here. I need Create Public Threads and Send Messages in Threads in this channel.",
        );
      }
      throw error;
    }
    const fields = {
      conversationId: body.conversationId,
      model: body.model ?? null,
      cwd: body.cwd ?? null,
    };
    let headerMessageId: string | null = null;
    try {
      headerMessageId = (await this.post(thread.threadId, headerText(fields)))
        .id;
    } catch (error) {
      this.logger.warn(
        { errorType: error instanceof Error ? error.name : 'UnknownError' },
        'Dispatch chat header failed',
      );
    }
    const chat = this.store.createChat({
      threadId: thread.threadId,
      guildId: event.guildId,
      parentChannelId: event.channelId,
      conversationId: body.conversationId,
      title: body.title ?? null,
      model: fields.model,
      cwd: fields.cwd,
      headerMessageId,
      openCursor: cursor,
      createdAt: this.now(),
    });
    this.store.resolveEvent(cursor, 'bound');
    return { status: 201, chat };
  }

  async reject(cursor: number, body: RejectBody) {
    const event = this.event(cursor);
    if (event.resolution === 'bound' || event.resolution === 'already_open')
      throw new ApiError(409, 'event_resolved', 'Event was already answered');
    if (event.resolution === 'rejected') return false;
    this.store.resolveEvent(cursor, 'rejected');
    const ref =
      typeof event.data.conversationRef === 'string'
        ? event.data.conversationRef
        : undefined;
    await this.reply(
      event.channelId,
      event.sourceMessageId,
      rejectText(body, ref),
    );
    return true;
  }

  // ---- header / close ------------------------------------------------------

  async update(
    threadId: string,
    fields: { model?: string | undefined; cwd?: string | undefined },
  ) {
    const chat = this.store.chat(threadId);
    if (!chat) throw notFound('Chat not found');
    if (chat.status !== 'open')
      throw new ApiError(409, 'chat_closed', 'Chat is closed');
    this.store.updateChat(threadId, {
      ...(fields.model !== undefined ? { model: fields.model } : {}),
      ...(fields.cwd !== undefined ? { cwd: fields.cwd } : {}),
    });
    const updated = this.store.chat(threadId)!;
    if (updated.headerMessageId) {
      const headerId = updated.headerMessageId;
      await this.pacer.run(threadId, () =>
        this.discord.edit(threadId, headerId, headerText(updated)),
      );
    }
    return updated;
  }

  /** Mark closed and post the pre-reacted ❌ prompt. Returns false if it was already closed. */
  async close(threadId: string, reason: CloseReason, detail?: string) {
    if (!this.store.closeChat(threadId, reason, this.now())) return false;
    this.typing.release(threadId);
    const text =
      reason === 'other' && detail
        ? `-# Relay disconnected: ${clean(detail, 200)}. React ❌ to delete this thread.`
        : PROMPTS[reason];
    if (!text) return true;
    try {
      const prompt = await this.post(threadId, text);
      this.store.setDeletePrompt(threadId, prompt.id);
      await this.pacer.run(threadId, () =>
        this.discord.react(threadId, prompt.id, '❌'),
      );
    } catch (error) {
      this.logger.warn(
        { errorType: error instanceof Error ? error.name : 'UnknownError' },
        'Dispatch chat close prompt failed',
      );
    }
    return true;
  }

  async closeByCommand(
    chat: ChatRecord,
    sourceMessageId: string,
    author: Author,
  ) {
    if (!(await this.close(chat.threadId, 'command'))) return false;
    this.append({
      kind: 'chat.close',
      guildId: chat.guildId,
      channelId: chat.threadId,
      threadId: chat.threadId,
      conversationId: chat.conversationId,
      sourceMessageId,
      data: { reason: 'command', author },
    });
    return true;
  }

  async disconnect(threadId: string, reason: CloseReason, detail?: string) {
    const chat = this.store.chat(threadId);
    if (!chat) throw notFound('Chat not found');
    await this.close(threadId, reason, detail);
    return this.store.chat(threadId)!;
  }

  /** Discord removed the thread, its channel or the guild: close silently and tell the bridge. */
  private vanished(chat: ChatRecord, reason: CloseReason) {
    if (!this.store.closeChat(chat.threadId, reason, this.now())) return;
    this.typing.release(chat.threadId);
    this.append({
      kind: 'chat.close',
      guildId: chat.guildId,
      channelId: chat.threadId,
      threadId: chat.threadId,
      conversationId: chat.conversationId,
      sourceMessageId: null,
      data: { reason },
    });
  }

  threadDeleted(threadId: string) {
    const chat = this.store.chat(threadId);
    if (!chat) return;
    this.vanished(chat, 'thread_deleted');
    this.store.setDeletePrompt(threadId, null);
  }

  channelDeleted(channelId: string) {
    this.threadDeleted(channelId);
    for (const chat of this.store.openChatsWhere(
      'parent_channel_id',
      channelId,
    ))
      this.vanished(chat, 'channel_deleted');
  }

  guildRemoved(guildId: string) {
    for (const chat of this.store.openChatsWhere('guild_id', guildId))
      this.vanished(chat, 'guild_removed');
  }

  /** The owner's ❌ on a closed chat's prompt deletes the thread. */
  async deletePromptReacted(
    messageId: string,
    userId: string,
    emoji: string | null,
  ) {
    if (emoji !== '❌' || !isOwner(userId)) return false;
    const chat = this.store.chatByPrompt(messageId);
    if (!chat || chat.status !== 'closed') return false;
    try {
      await this.discord.deleteThread(chat.threadId);
    } catch (error) {
      if (error instanceof ApiError && error.status === 403)
        await this.reply(
          chat.threadId,
          null,
          "I can't delete this thread: I need the Manage Threads permission.",
        );
      else throw error;
    }
    return true;
  }
}
