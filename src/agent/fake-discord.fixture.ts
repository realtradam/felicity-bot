import { createHash } from 'node:crypto';
import { ApiError, notFound } from './http.js';
import type {
  AgentDiscord,
  ChannelInfo,
  GuildInfo,
  MessageInfo,
  ChannelProbe,
  MessageQuery,
  SendOptions,
} from './discord.js';
import { channelUrl } from './discord.js';

export const GUILD = '100000000000000001';
export const CHANNEL = '200000000000000001';
export const BOT = '690681378718613615';

/** In-memory AgentDiscord for tests: records every write in `calls`. */
export class FakeDiscord implements AgentDiscord {
  calls: { op: string; channelId: string; args: unknown[] }[] = [];
  isReady = true;
  private nextId = 300000000000000000n;
  guildList: GuildInfo[] = [
    { id: GUILD, name: 'Notifs', memberCount: 5, iconUrl: null },
    {
      id: '100000000000000002',
      name: 'Other server',
      memberCount: 9,
      iconUrl: null,
    },
  ];
  channels = new Map<string, ChannelInfo>([
    [CHANNEL, this.makeChannel(CHANNEL, 'general', 'text')],
    [
      '200000000000000002',
      this.makeChannel('200000000000000002', 'dev-notes', 'text'),
    ],
    [
      '200000000000000003',
      this.makeChannel('200000000000000003', 'forum-dev', 'forum'),
    ],
  ]);
  messageStore = new Map<string, MessageInfo>();
  denied = new Set<string>();
  missingThreads = new Set<string>();
  /** Channels Felicity can no longer see: lookups 404, a forced fetch says 50001. */
  inaccessible = new Set<string>();
  deletedThreads: string[] = [];
  failSendAfter?: number;
  /** Thrown by the next sends (e.g. an attachment-too-large 502). */
  failSendWith?: ApiError;
  /** Files of every message (Felicity uploads and fake user attachments). */
  files = new Map<
    string,
    { filename: string; contentType: string; size: number; sha256: string }[]
  >();

  /** A user message as Discord would deliver it (harness, tests). */
  addUserMessage(
    channelId: string,
    input: {
      content: string;
      author: { id: string; username: string; displayName: string };
      attachments?: MessageInfo['attachments'];
      replyTo?: string | null;
      guildId?: string;
    },
  ): MessageInfo {
    const id = this.id();
    const guildId =
      input.guildId ?? this.channels.get(channelId)?.guildId ?? GUILD;
    const message: MessageInfo = {
      id,
      channelId,
      guildId,
      url: `${channelUrl(guildId, channelId)}/${id}`,
      author: { ...input.author, bot: false },
      fromFelicity: false,
      timestamp: new Date(0).toISOString(),
      editedTimestamp: null,
      content: input.content,
      attachments: input.attachments ?? [],
      embeds: [],
      replyTo: input.replyTo ? { messageId: input.replyTo, channelId } : null,
      reactions: [],
    };
    this.messageStore.set(id, message);
    return message;
  }

  makeChannel(
    id: string,
    name: string,
    type: ChannelInfo['type'],
    parentId: string | null = null,
  ): ChannelInfo {
    return {
      id,
      name,
      type,
      guildId: GUILD,
      guildName: 'Notifs',
      parentId,
      parentName: null,
      archived: false,
      canRead: true,
      canSend: type !== 'forum',
      url: channelUrl(GUILD, id),
    };
  }

  id() {
    this.nextId += 1n;
    return String(this.nextId);
  }

  ready() {
    return this.isReady;
  }
  user() {
    return { id: BOT, username: 'Felicity' };
  }
  guilds() {
    return this.guildList;
  }
  guild(guildId: string) {
    const guild = this.guildList.find((entry) => entry.id === guildId);
    if (!guild) throw notFound('Guild not found');
    return guild;
  }
  async guildChannels(guildId: string) {
    this.guild(guildId);
    return [...this.channels.values()].filter(
      (channel) => channel.guildId === guildId,
    );
  }
  cachedChannels() {
    return [...this.channels.values()];
  }
  async channel(channelId: string) {
    const channel = this.channels.get(channelId);
    if (!channel || this.inaccessible.has(channelId))
      throw notFound('Channel not found');
    return channel;
  }
  async messages(channelId: string, query: MessageQuery) {
    await this.channel(channelId);
    this.calls.push({ op: 'messages', channelId, args: [query] });
    return [...this.messageStore.values()]
      .filter((message) => message.channelId === channelId)
      .slice(-query.limit);
  }
  async message(channelId: string, messageId: string) {
    const message = this.messageStore.get(messageId);
    if (!message || message.channelId !== channelId)
      throw notFound('Message not found');
    return message;
  }
  async assertCan(channelId: string, action: 'send' | 'react' | 'thread') {
    const channel = await this.channel(channelId);
    if (this.denied.has(`${channelId}:${action}`))
      throw new ApiError(
        403,
        'missing_permissions',
        `Felicity can't ${action} in #${channel.name}`,
      );
    return channel;
  }
  async send(channelId: string, content: string, options: SendOptions = {}) {
    const channel = await this.channel(channelId);
    if (this.failSendWith) throw this.failSendWith;
    if (
      this.failSendAfter !== undefined &&
      this.calls.filter((call) => call.op === 'send').length >=
        this.failSendAfter
    )
      throw new ApiError(502, 'discord_error', 'Discord failed');
    this.calls.push({ op: 'send', channelId, args: [content, options] });
    const id = this.id();
    const guildId = channel.guildId;
    if (options.files?.length)
      this.files.set(
        id,
        options.files.map((file) => ({
          filename: file.name,
          contentType: file.contentType,
          size: file.data.length,
          sha256: createHash('sha256').update(file.data).digest('hex'),
        })),
      );
    this.messageStore.set(id, {
      id,
      channelId,
      guildId,
      url: `${channelUrl(guildId, channelId)}/${id}`,
      author: {
        id: BOT,
        username: 'Felicity',
        displayName: 'Felicity',
        bot: true,
      },
      fromFelicity: true,
      timestamp: new Date(0).toISOString(),
      editedTimestamp: null,
      content,
      attachments: [],
      embeds: [],
      replyTo: options.replyTo
        ? { messageId: options.replyTo, channelId }
        : null,
      reactions: [],
    });
    return { id, url: `${channelUrl(guildId, channelId)}/${id}` };
  }
  async edit(channelId: string, messageId: string, content: string) {
    const message = await this.message(channelId, messageId);
    if (!message.fromFelicity)
      throw new ApiError(
        403,
        'not_own_message',
        'Felicity can only edit her own messages',
      );
    this.calls.push({ op: 'edit', channelId, args: [messageId, content] });
    message.content = content;
    return { id: messageId, url: message.url };
  }
  async react(channelId: string, messageId: string, emoji: string) {
    this.calls.push({ op: 'react', channelId, args: [messageId, emoji] });
    const message = this.messageStore.get(messageId);
    if (
      message &&
      !message.reactions.some((entry) => entry.emoji === emoji && entry.me)
    )
      message.reactions.push({ emoji, count: 1, me: true });
  }
  async unreact(channelId: string, messageId: string, emoji: string) {
    this.calls.push({ op: 'unreact', channelId, args: [messageId, emoji] });
    const message = this.messageStore.get(messageId);
    if (message)
      message.reactions = message.reactions.filter(
        (entry) => !(entry.emoji === emoji && entry.me),
      );
  }
  async typing(channelId: string) {
    this.calls.push({ op: 'typing', channelId, args: [] });
  }
  async createThread(
    channelId: string,
    sourceMessageId: string | null,
    name: string,
  ) {
    await this.channel(channelId);
    const id = this.id();
    this.channels.set(id, this.makeChannel(id, name, 'thread', channelId));
    this.calls.push({
      op: 'createThread',
      channelId,
      args: [sourceMessageId, name],
    });
    return { threadId: id, url: channelUrl(GUILD, id) };
  }
  async probeChannel(channelId: string): Promise<ChannelProbe> {
    this.calls.push({ op: 'probe', channelId, args: [] });
    if (this.inaccessible.has(channelId)) return { state: 'forbidden' };
    const channel = this.channels.get(channelId);
    if (channel) return { state: 'present', thread: channel.type === 'thread' };
    return { state: 'deleted', thread: this.missingThreads.has(channelId) };
  }
  async threadExists(threadId: string) {
    return !this.missingThreads.has(threadId) && this.channels.has(threadId);
  }
  async deleteThread(threadId: string) {
    this.deletedThreads.push(threadId);
    this.channels.delete(threadId);
  }

  ops(op: string) {
    return this.calls.filter((call) => call.op === op);
  }
}
