import { ApiError, notFound } from './http.js';
import type {
  AgentDiscord,
  ChannelInfo,
  GuildInfo,
  MessageInfo,
  MessageQuery,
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
  deletedThreads: string[] = [];
  failSendAfter?: number;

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
    if (!channel) throw notFound('Channel not found');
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
  async send(
    channelId: string,
    content: string,
    options: { replyTo?: string | undefined; suppressEmbeds?: boolean } = {},
  ) {
    await this.channel(channelId);
    if (
      this.failSendAfter !== undefined &&
      this.calls.filter((call) => call.op === 'send').length >=
        this.failSendAfter
    )
      throw new ApiError(502, 'discord_error', 'Discord failed');
    this.calls.push({ op: 'send', channelId, args: [content, options] });
    const id = this.id();
    this.messageStore.set(id, {
      id,
      channelId,
      guildId: GUILD,
      url: `${channelUrl(GUILD, channelId)}/${id}`,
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
      replyTo: null,
      reactions: [],
    });
    return { id, url: `${channelUrl(GUILD, channelId)}/${id}` };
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
  }
  async unreact(channelId: string, messageId: string, emoji: string) {
    this.calls.push({ op: 'unreact', channelId, args: [messageId, emoji] });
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
