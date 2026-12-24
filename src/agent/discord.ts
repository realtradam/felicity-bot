import { openAsBlob } from 'node:fs';
import {
  ChannelType,
  DiscordAPIError,
  MessageFlags,
  PermissionFlagsBits,
  REST,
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
import { Agent } from 'undici';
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

/** A file Felicity uploads with a message (board images and videos), read from disk. */
export interface OutgoingFile {
  name: string;
  path: string;
  size: number;
  contentType: string;
}

export interface SendOptions {
  replyTo?: string | undefined;
  suppressEmbeds?: boolean;
  files?: OutgoingFile[];
  /** At most 25 characters. Discord answers a repeat with the message it already has. */
  nonce?: string;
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
  /** Largest file Discord accepts from Felicity in this server, in bytes. */
  uploadLimit(guildId: string): number;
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

/** Discord refused a message because of its size: nothing was posted. */
export class UploadTooLargeError extends ApiError {
  constructor(
    /** `file`: one file is over its limit; `request`: Discord did not say which. */
    readonly scope: 'file' | 'request',
    readonly discordStatus: number,
    readonly discordCode: string,
  ) {
    super(502, 'discord_error', 'Discord rejected an attachment as too large');
  }
}

const MIB = 1024 * 1024;

/**
 * Discord's per-file upload limit for a bot in a server: 20 MiB, 50 MB from boost level 2
 * and 100 MB at level 3 (docs.discord.com/developers/reference#uploading-files).
 */
export function uploadLimitForTier(premiumTier: number): number {
  return (premiumTier >= 3 ? 100 : premiumTier === 2 ? 50 : 20) * MIB;
}

/** 60 s plus 2 s per MiB: about 0.5 MiB/s in the worst case. */
export function uploadTimeoutMs(bytes: number): number {
  return Math.min(60_000 + Math.ceil(bytes / MIB) * 2_000, 30 * 60_000);
}

/** Translate discord.js REST failures into API errors without leaking request details. */
export function mapDiscordError(error: unknown, what: string): never {
  if (error instanceof ApiError) throw error;
  if (error instanceof DiscordAPIError) {
    const code = Number(error.code);
    if (error.status === 413 || code === 40005 || code === 50045)
      throw new UploadTooLargeError(
        code === 50045 ? 'file' : 'request',
        error.status,
        String(error.code ?? 'none').slice(0, 20),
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
  /** Own REST client for file uploads (long timeout, no blind repeats). */
  private uploads?: REST;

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

  uploadLimit(guildId: string) {
    return uploadLimitForTier(
      this.client.guilds.cache.get(guildId)?.premiumTier ?? 0,
    );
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

  /**
   * Post a message with files. The files are streamed from disk instead of being held in
   * memory, with a timeout that fits their size (discord.js allows 15 s for everything),
   * and without automatic repeats: the caller knows how to repeat safely.
   */
  private async upload(
    channelId: string,
    guildId: string,
    content: string,
    options: SendOptions,
    files: OutgoingFile[],
  ): Promise<SentMessage> {
    this.uploads ??= new REST({
      ...(this.client.options.rest?.api
        ? { api: this.client.options.rest.api }
        : {}),
      retries: 0,
      timeout: 30 * 60_000,
      // A slow upload must not end at undici's default of five minutes.
      agent: new Agent({ headersTimeout: 30 * 60_000 }),
      hashSweepInterval: 0,
      handlerSweepInterval: 0,
    });
    this.uploads.setToken(this.client.token ?? '');
    const form = new FormData();
    form.append(
      'payload_json',
      JSON.stringify({
        content,
        allowed_mentions: { parse: [], replied_user: false },
        ...(options.nonce ? { nonce: options.nonce, enforce_nonce: true } : {}),
        ...(options.replyTo
          ? {
              message_reference: {
                message_id: options.replyTo,
                fail_if_not_exists: false,
              },
            }
          : {}),
        ...(options.suppressEmbeds
          ? { flags: MessageFlags.SuppressEmbeds }
          : {}),
        attachments: files.map((file, id) => ({ id, filename: file.name })),
      }),
    );
    let bytes = 0;
    for (const [index, file] of files.entries()) {
      bytes += file.size;
      form.append(
        `files[${index}]`,
        await openAsBlob(file.path, { type: file.contentType }),
        file.name,
      );
    }
    const sent = (await this.uploads.post(Routes.channelMessages(channelId), {
      body: form,
      passThroughBody: true,
      signal: AbortSignal.timeout(uploadTimeoutMs(bytes)),
    })) as { id: string };
    return { id: sent.id, url: `${channelUrl(guildId, channelId)}/${sent.id}` };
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
    if (options.nonce) {
      payload.nonce = options.nonce;
      payload.enforceNonce = true;
    }
    try {
      if (options.files?.length)
        return await this.upload(
          channelId,
          channel.guild.id,
          content,
          options,
          options.files,
        );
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
