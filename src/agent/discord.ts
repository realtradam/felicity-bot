import {
  ChannelType,
  DiscordAPIError,
  MessageFlags,
  PermissionFlagsBits,
  Routes,
  ThreadAutoArchiveDuration,
} from 'discord.js';
import type {
  Client,
  Guild,
  GuildBasedChannel,
  GuildMember,
  Message,
  MessageCreateOptions,
  MessageEditOptions,
  PermissionResolvable,
} from 'discord.js';
import { ApiError, notFound } from './http.js';

export type ChannelKind =
  'text' | 'announcement' | 'forum' | 'media' | 'voice' | 'stage' | 'thread';

export const CHANNEL_KINDS: ChannelKind[] = [
  'text',
  'announcement',
  'forum',
  'media',
  'voice',
  'stage',
  'thread',
];

export interface GuildInfo {
  id: string;
  name: string;
  memberCount: number;
  iconUrl: string | null;
}

export interface ChannelInfo {
  id: string;
  name: string;
  type: ChannelKind;
  guildId: string;
  guildName: string;
  parentId: string | null;
  parentName: string | null;
  archived: boolean;
  canRead: boolean;
  canSend: boolean;
  url: string;
}

export interface MessageInfo {
  id: string;
  channelId: string;
  guildId: string | null;
  url: string;
  author: { id: string; username: string; displayName: string; bot: boolean };
  fromFelicity: boolean;
  timestamp: string;
  editedTimestamp: string | null;
  content: string;
  attachments: {
    id: string;
    filename: string;
    url: string;
    contentType: string | null;
    size: number;
  }[];
  embeds: {
    title: string | null;
    description: string | null;
    url: string | null;
  }[];
  replyTo: { messageId: string; channelId: string } | null;
  reactions: { emoji: string; count: number; me: boolean }[];
}

export interface SentMessage {
  id: string;
  url: string;
}

/** A file Felicity uploads with a message (board images, IMG-A). */
export interface OutgoingFile {
  name: string;
  data: Buffer;
  contentType: string;
}

export interface SendOptions {
  replyTo?: string | undefined;
  suppressEmbeds?: boolean;
  files?: OutgoingFile[];
}

export interface MessageQuery {
  limit: number;
  before?: string;
  after?: string;
  around?: string;
}

/** Everything the agent API and chat service need from Discord, as plain data. */
export type ChannelProbe =
  | { state: 'present'; thread: boolean }
  | { state: 'deleted'; thread: boolean }
  | { state: 'forbidden' }
  | { state: 'unknown' };

export interface AgentDiscord {
  ready(): boolean;
  user(): { id: string; username: string } | null;
  guilds(): GuildInfo[];
  guild(guildId: string): GuildInfo;
  guildChannels(guildId: string): Promise<ChannelInfo[]>;
  cachedChannels(): ChannelInfo[];
  channel(channelId: string): Promise<ChannelInfo>;
  messages(channelId: string, query: MessageQuery): Promise<MessageInfo[]>;
  message(channelId: string, messageId: string): Promise<MessageInfo>;
  /** Throws 403/404 unless Felicity may perform `action` in the channel. */
  assertCan(
    channelId: string,
    action: 'send' | 'react' | 'thread',
  ): Promise<ChannelInfo>;
  send(
    channelId: string,
    content: string,
    options?: SendOptions,
  ): Promise<SentMessage>;
  edit(
    channelId: string,
    messageId: string,
    content: string,
    options?: { suppressEmbeds?: boolean; ownOnly?: boolean },
  ): Promise<SentMessage>;
  react(channelId: string, messageId: string, emoji: string): Promise<void>;
  unreact(channelId: string, messageId: string, emoji: string): Promise<void>;
  typing(channelId: string): Promise<void>;
  createThread(
    channelId: string,
    sourceMessageId: string | null,
    name: string,
  ): Promise<{ threadId: string; url: string }>;
  /** false only when Discord says the thread is gone; undefined when unknown. */
  threadExists(threadId: string): Promise<boolean | undefined>;
  /**
   * Resolve a channel bypassing the cache: `deleted` only on Discord 10003/10004,
   * `forbidden` on 50001/50013, `unknown` on any other failure.
   */
  probeChannel(channelId: string): Promise<ChannelProbe>;
  deleteThread(threadId: string): Promise<void>;
}

export function channelUrl(guildId: string, channelId: string) {
  return `https://discord.com/channels/${guildId}/${channelId}`;
}

function kindOf(type: ChannelType): ChannelKind | undefined {
  switch (type) {
    case ChannelType.GuildText:
      return 'text';
    case ChannelType.GuildAnnouncement:
      return 'announcement';
    case ChannelType.GuildForum:
      return 'forum';
    case ChannelType.GuildMedia:
      return 'media';
    case ChannelType.GuildVoice:
      return 'voice';
    case ChannelType.GuildStageVoice:
      return 'stage';
    case ChannelType.PublicThread:
    case ChannelType.PrivateThread:
    case ChannelType.AnnouncementThread:
      return 'thread';
    default:
      return undefined;
  }
}

const PERMISSION_NAMES: Record<string, string> = {
  ViewChannel: 'View Channel',
  ReadMessageHistory: 'Read Message History',
  SendMessages: 'Send Messages',
  SendMessagesInThreads: 'Send Messages in Threads',
  AddReactions: 'Add Reactions',
  CreatePublicThreads: 'Create Public Threads',
  ManageThreads: 'Manage Threads',
};

/** Translate discord.js REST failures into API errors without leaking request details. */
export function mapDiscordError(error: unknown, what: string): never {
  if (error instanceof ApiError) throw error;
  if (error instanceof DiscordAPIError) {
    const code = Number(error.code);
    if (code === 40005)
      throw new ApiError(
        502,
        'discord_error',
        'Discord rejected an attachment as too large',
      );
    if ([10003, 10004, 10008, 10013].includes(code))
      throw notFound(`${what} not found or not visible to Felicity`);
    if (code === 10014)
      throw new ApiError(400, 'invalid_request', 'Unknown emoji');
    if ([50001, 50013, 50083].includes(code))
      throw new ApiError(
        403,
        'missing_permissions',
        `Felicity lacks access or permission for ${what}` +
          (code === 50083 ? ' (thread is archived)' : ''),
      );
    if (code === 50035 || error.status === 400)
      throw new ApiError(400, 'invalid_request', `Discord rejected ${what}`);
    throw new ApiError(502, 'discord_error', `Discord failed: ${what}`);
  }
  throw error;
}

/** `<:name:id>`, `<a:name:id>`, `name:id`, `a:name:id` → `name:id`; Unicode → URL-encoded. */
export function reactionPath(emoji: string): string {
  const custom = /^<?a?:?([A-Za-z0-9_~]{1,32}):(\d{17,20})>?$/.exec(emoji);
  if (custom) return `${custom[1]}:${custom[2]}`;
  if (!emoji || emoji.length > 64 || /[\s<>:/]/.test(emoji))
    throw new ApiError(400, 'invalid_request', 'Invalid emoji');
  return encodeURIComponent(emoji);
}

function cut(value: string | null | undefined, max: number) {
  if (value == null) return null;
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function toMessageInfo(message: Message, botId: string | undefined) {
  const info: MessageInfo = {
    id: message.id,
    channelId: message.channelId,
    guildId: message.guildId,
    url: message.url,
    author: {
      id: message.author.id,
      username: message.author.username,
      displayName:
        message.member?.displayName ??
        message.author.globalName ??
        message.author.username,
      bot: message.author.bot,
    },
    fromFelicity: Boolean(botId && message.author.id === botId),
    timestamp: new Date(message.createdTimestamp).toISOString(),
    editedTimestamp: message.editedTimestamp
      ? new Date(message.editedTimestamp).toISOString()
      : null,
    content: message.content,
    attachments: [...message.attachments.values()].map((attachment) => ({
      id: attachment.id,
      filename: attachment.name,
      url: attachment.url,
      contentType: attachment.contentType ?? null,
      size: attachment.size,
    })),
    embeds: message.embeds.map((embed) => ({
      title: cut(embed.title, 256),
      description: cut(embed.description, 500),
      url: embed.url ?? null,
    })),
    replyTo: message.reference?.messageId
      ? {
          messageId: message.reference.messageId,
          channelId: message.reference.channelId,
        }
      : null,
    reactions: [...message.reactions.cache.values()].map((reaction) => ({
      emoji: reaction.emoji.id
        ? `<${reaction.emoji.animated ? 'a' : ''}:${reaction.emoji.name ?? '_'}:${reaction.emoji.id}>`
        : (reaction.emoji.name ?? ''),
      count: reaction.count ?? 0,
      me: reaction.me,
    })),
  };
  return info;
}

type MessageChannel = GuildBasedChannel & {
  messages: Message['channel']['messages'];
  send: (options: MessageCreateOptions) => Promise<Message>;
  sendTyping: () => Promise<void>;
};

const compareIds = (a: string, b: string) =>
  BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;

export class DiscordAdapter implements AgentDiscord {
  constructor(private readonly client: Client) {}

  ready() {
    return this.client.isReady();
  }

  user() {
    const user = this.client.user;
    return user ? { id: user.id, username: user.username } : null;
  }

  private requireReady() {
    if (!this.client.isReady())
      throw new ApiError(
        503,
        'discord_unavailable',
        "Felicity's Discord connection is not ready",
      );
  }

  private guildInfo(guild: Guild): GuildInfo {
    return {
      id: guild.id,
      name: guild.name,
      memberCount: guild.memberCount,
      iconUrl: guild.iconURL() ?? null,
    };
  }

  guilds() {
    this.requireReady();
    return [...this.client.guilds.cache.values()].map((guild) =>
      this.guildInfo(guild),
    );
  }

  private rawGuild(guildId: string) {
    this.requireReady();
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw notFound('Guild not found or Felicity is not in it');
    return guild;
  }

  guild(guildId: string) {
    return this.guildInfo(this.rawGuild(guildId));
  }

  private async me(guild: Guild): Promise<GuildMember> {
    return guild.members.me ?? (await guild.members.fetchMe());
  }

  private info(
    channel: GuildBasedChannel,
    me: GuildMember,
  ): ChannelInfo | undefined {
    const type = kindOf(channel.type);
    if (!type) return undefined;
    const permissions = channel.permissionsFor(me);
    if (!permissions?.has(PermissionFlagsBits.ViewChannel)) return undefined;
    const thread = channel.isThread();
    const parent = channel.parent;
    return {
      id: channel.id,
      name: channel.name,
      type,
      guildId: channel.guild.id,
      guildName: channel.guild.name,
      parentId: parent?.id ?? null,
      parentName: parent?.name ?? null,
      archived: thread ? Boolean(channel.archived) : false,
      canRead: permissions.has(PermissionFlagsBits.ReadMessageHistory),
      canSend:
        type === 'forum' || type === 'media'
          ? false
          : permissions.has(
              thread
                ? PermissionFlagsBits.SendMessagesInThreads
                : PermissionFlagsBits.SendMessages,
            ),
      url: channelUrl(channel.guild.id, channel.id),
    };
  }

  async guildChannels(guildId: string) {
    const guild = this.rawGuild(guildId);
    const me = await this.me(guild);
    const channels = new Map<string, GuildBasedChannel>();
    for (const channel of guild.channels.cache.values())
      channels.set(channel.id, channel);
    try {
      const active = await guild.channels.fetchActiveThreads();
      for (const thread of active.threads.values())
        channels.set(thread.id, thread);
    } catch {
      /* Cached threads still listed when active-thread lookup is denied. */
    }
    return [...channels.values()].flatMap((channel) => {
      const info = this.info(channel, me);
      return info ? [info] : [];
    });
  }

  cachedChannels() {
    this.requireReady();
    return [...this.client.guilds.cache.values()].flatMap((guild) => {
      const me = guild.members.me;
      if (!me) return [];
      return [...guild.channels.cache.values()].flatMap((channel) => {
        const info = this.info(channel, me);
        return info ? [info] : [];
      });
    });
  }

  private async raw(channelId: string): Promise<GuildBasedChannel> {
    this.requireReady();
    let channel;
    try {
      channel = await this.client.channels.fetch(channelId);
    } catch (error) {
      mapDiscordError(error, 'Channel');
    }
    if (!channel || channel.isDMBased())
      throw notFound('Channel not found or not visible to Felicity');
    return channel;
  }

  private async withMe(channelId: string) {
    const channel = await this.raw(channelId);
    const me = await this.me(channel.guild);
    const info = this.info(channel, me);
    if (!info) throw notFound('Channel not found or not visible to Felicity');
    return { channel, me, info };
  }

  async channel(channelId: string) {
    return (await this.withMe(channelId)).info;
  }

  private require(
    channel: GuildBasedChannel,
    me: GuildMember,
    needed: (keyof typeof PermissionFlagsBits)[],
    verb: string,
  ) {
    const permissions = channel.permissionsFor(me);
    const missing = needed.filter(
      (name) =>
        !permissions?.has(PermissionFlagsBits[name] as PermissionResolvable),
    );
    if (missing.length)
      throw new ApiError(
        403,
        'missing_permissions',
        `Felicity can't ${verb} in #${channel.name} (needs ${missing
          .map((name) => PERMISSION_NAMES[name] ?? name)
          .join(', ')}).`,
      );
  }

  private messageChannel(channel: GuildBasedChannel): MessageChannel {
    if (!channel.isTextBased())
      throw new ApiError(
        400,
        'invalid_request',
        `#${channel.name} has no messages of its own (post in one of its threads)`,
      );
    return channel as unknown as MessageChannel;
  }

  private async readable(channelId: string) {
    const { channel, me } = await this.withMe(channelId);
    this.require(
      channel,
      me,
      ['ViewChannel', 'ReadMessageHistory'],
      'read messages',
    );
    return this.messageChannel(channel);
  }

  async assertCan(channelId: string, action: 'send' | 'react' | 'thread') {
    const { channel, me, info } = await this.withMe(channelId);
    if (action === 'send')
      this.require(
        channel,
        me,
        [
          'ViewChannel',
          channel.isThread() ? 'SendMessagesInThreads' : 'SendMessages',
        ],
        'send messages',
      );
    else if (action === 'react')
      this.require(
        channel,
        me,
        ['ViewChannel', 'ReadMessageHistory', 'AddReactions'],
        'add reactions',
      );
    else
      this.require(
        channel,
        me,
        ['ViewChannel', 'CreatePublicThreads', 'SendMessagesInThreads'],
        'create chat threads',
      );
    this.messageChannel(channel);
    return info;
  }

  async messages(channelId: string, query: MessageQuery) {
    const channel = await this.readable(channelId);
    try {
      const fetched = await channel.messages.fetch({ ...query, cache: false });
      const botId = this.client.user?.id;
      return [...fetched.values()]
        .sort((a, b) => compareIds(a.id, b.id))
        .map((message) => toMessageInfo(message, botId));
    } catch (error) {
      mapDiscordError(error, 'Messages');
    }
  }

  async message(channelId: string, messageId: string) {
    const channel = await this.readable(channelId);
    try {
      const message = await channel.messages.fetch({
        message: messageId,
        cache: false,
        force: true,
      });
      return toMessageInfo(message, this.client.user?.id);
    } catch (error) {
      mapDiscordError(error, 'Message');
    }
  }

  async send(channelId: string, content: string, options: SendOptions = {}) {
    const { channel } = await this.withMe(channelId);
    const target = this.messageChannel(channel);
    const payload: MessageCreateOptions = {
      content,
      allowedMentions: { parse: [], repliedUser: false },
    };
    if (options.replyTo)
      payload.reply = {
        messageReference: options.replyTo,
        failIfNotExists: false,
      };
    if (options.suppressEmbeds) payload.flags = MessageFlags.SuppressEmbeds;
    if (options.files?.length)
      payload.files = options.files.map((file) => ({
        attachment: file.data,
        name: file.name,
        contentType: file.contentType,
      }));
    try {
      const sent = await target.send(payload);
      return { id: sent.id, url: sent.url };
    } catch (error) {
      mapDiscordError(error, `sending in #${channel.name}`);
    }
  }

  async edit(
    channelId: string,
    messageId: string,
    content: string,
    options: { suppressEmbeds?: boolean; ownOnly?: boolean } = {},
  ) {
    const { channel } = await this.withMe(channelId);
    const target = this.messageChannel(channel);
    let message: Message;
    try {
      message = await target.messages.fetch({ message: messageId });
    } catch (error) {
      mapDiscordError(error, 'Message');
    }
    if (message.author.id !== this.client.user?.id)
      throw new ApiError(
        403,
        'not_own_message',
        'Felicity can only edit her own messages',
      );
    const payload: MessageEditOptions = {
      content,
      allowedMentions: { parse: [], repliedUser: false },
    };
    if (options.suppressEmbeds) payload.flags = MessageFlags.SuppressEmbeds;
    try {
      const edited = await message.edit(payload);
      return { id: edited.id, url: edited.url };
    } catch (error) {
      mapDiscordError(error, 'editing the message');
    }
  }

  async react(channelId: string, messageId: string, emoji: string) {
    const path = reactionPath(emoji);
    this.requireReady();
    try {
      await this.client.rest.put(
        Routes.channelMessageOwnReaction(channelId, messageId, path),
      );
    } catch (error) {
      mapDiscordError(error, 'reaction');
    }
  }

  async unreact(channelId: string, messageId: string, emoji: string) {
    const path = reactionPath(emoji);
    this.requireReady();
    try {
      await this.client.rest.delete(
        Routes.channelMessageOwnReaction(channelId, messageId, path),
      );
    } catch (error) {
      mapDiscordError(error, 'reaction');
    }
  }

  async typing(channelId: string) {
    const { channel } = await this.withMe(channelId);
    await this.messageChannel(channel).sendTyping();
  }

  async createThread(
    channelId: string,
    sourceMessageId: string | null,
    name: string,
  ) {
    const { channel } = await this.withMe(channelId);
    if (
      channel.type !== ChannelType.GuildText &&
      channel.type !== ChannelType.GuildAnnouncement
    )
      throw new ApiError(
        400,
        'invalid_request',
        'Chat threads need a text or announcement channel',
      );
    const options = {
      name,
      autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
      reason: 'Dispatch chat thread',
    };
    try {
      if (sourceMessageId) {
        const source = await channel.messages
          .fetch({ message: sourceMessageId })
          .catch(() => undefined);
        if (source && !source.hasThread) {
          const thread = await source.startThread(options);
          return { threadId: thread.id, url: thread.url };
        }
      }
      const thread =
        channel.type === ChannelType.GuildAnnouncement
          ? await channel.threads.create({
              ...options,
              type: ChannelType.AnnouncementThread,
            })
          : await channel.threads.create({
              ...options,
              type: ChannelType.PublicThread,
            });
      return { threadId: thread.id, url: thread.url };
    } catch (error) {
      mapDiscordError(error, `creating a thread in #${channel.name}`);
    }
  }

  async threadExists(threadId: string) {
    this.requireReady();
    try {
      const channel = await this.client.channels.fetch(threadId);
      return Boolean(channel);
    } catch (error) {
      if (
        error instanceof DiscordAPIError &&
        [10003, 50001].includes(Number(error.code))
      )
        return false;
      return undefined;
    }
  }

  async probeChannel(channelId: string): Promise<ChannelProbe> {
    this.requireReady();
    const thread =
      this.client.channels.cache.get(channelId)?.isThread() ?? false;
    try {
      const channel = await this.client.channels.fetch(channelId, {
        force: true,
      });
      if (!channel) return { state: 'unknown' };
      return { state: 'present', thread: channel.isThread() };
    } catch (error) {
      if (error instanceof DiscordAPIError) {
        const code = Number(error.code);
        if (code === 10003 || code === 10004)
          return { state: 'deleted', thread };
        if (code === 50001 || code === 50013) return { state: 'forbidden' };
      }
      return { state: 'unknown' };
    }
  }

  async deleteThread(threadId: string) {
    const channel = await this.raw(threadId);
    if (!channel.isThread())
      throw new ApiError(400, 'invalid_request', 'Not a thread');
    try {
      await channel.delete('Owner reacted ❌ to delete the Dispatch chat');
    } catch (error) {
      mapDiscordError(error, 'deleting the thread (needs Manage Threads)');
    }
  }
}
