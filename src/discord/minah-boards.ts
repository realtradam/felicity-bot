import { ChannelType } from 'discord.js';
import type { Message } from 'discord.js';
import { parseMinahCommand } from '../agent/boards/commands.js';
import type { MinahCommand } from '../agent/boards/commands.js';
import type {
  BoardService,
  ForwardedBoardMessage,
} from '../agent/boards/service.js';
import type { BoardAuthor, BoardLinkRecord } from '../agent/boards/store.js';
import * as text from '../agent/boards/text.js';
import { RESTRICTED_REPLY, isOwner } from '../agent/owner.js';
import { RESTRICTED_COOLDOWN_MS } from './dispatch-chat.js';

/** A2.1: the Discord channel types a board may be attached to (no forum/media/stage). */
const ATTACHABLE_TYPES = new Set<ChannelType>([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildVoice,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
  ChannelType.AnnouncementThread,
]);

/**
 * The parts of a Discord message the board bridge looks at, as plain data so the offline
 * harness and tests drive exactly the same gate as `MessageCreate`.
 */
export interface BoardIncomingMessage {
  id: string;
  channelId: string;
  /** null outside guilds. */
  guildId: string | null;
  /** Bot, webhook or system message (never handled, D12). */
  automated: boolean;
  content: string;
  cleanContent: string;
  author: { id: string; username: string; displayName: string };
  attachments: ForwardedBoardMessage['attachments'];
  /** `message.reference` when it points into the same channel. */
  replyToMessageId: string | null;
  url: string;
  /** A2.1 step 1: the channel kind accepts boards. */
  attachableChannel: boolean;
}

export function fromDiscordMessage(message: Message): BoardIncomingMessage {
  const reference = message.reference;
  return {
    id: message.id,
    channelId: message.channelId,
    guildId: message.guildId,
    automated: Boolean(
      message.author.bot || message.webhookId || message.system,
    ),
    content: message.content,
    get cleanContent() {
      return message.cleanContent;
    },
    author: {
      id: message.author.id,
      username: message.author.username,
      displayName:
        message.member?.displayName ??
        message.author.globalName ??
        message.author.username,
    },
    attachments: [...message.attachments.values()].map((attachment) => ({
      id: attachment.id,
      filename: attachment.name,
      url: attachment.url,
      contentType: attachment.contentType ?? null,
      size: attachment.size,
    })),
    replyToMessageId:
      reference?.messageId && reference.channelId === message.channelId
        ? reference.messageId
        : null,
    url: message.url,
    attachableChannel: ATTACHABLE_TYPES.has(message.channel.type),
  };
}

function boardAuthor(message: BoardIncomingMessage): BoardAuthor {
  return { ...message.author, isOwner: isOwner(message.author.id) };
}

/** What `handle` did (the harness reports it). */
export interface BoardHandling {
  consumed: boolean;
  eventCursor: number | null;
}

/**
 * Discord side of the Minah message-board bridge (A2, A3): owner-only commands (D1, the
 * Dispatch owner gate and restricted reply), forwarding, and the lifecycle hooks. An
 * attached channel is dedicated (D3): every message there is consumed.
 */
export class MinahBoards {
  /** Same semantics as Dispatch restricted mode: `channelId:userId`, 5 min. */
  private readonly cooldowns = new Map<string, number>();

  constructor(
    private readonly service: BoardService,
    private readonly now: () => number = Date.now,
  ) {}

  private async restricted(message: BoardIncomingMessage): Promise<void> {
    const key = `${message.channelId}:${message.author.id}`;
    const now = this.now();
    const last = this.cooldowns.get(key);
    if (last !== undefined && now - last < RESTRICTED_COOLDOWN_MS) return;
    this.cooldowns.set(key, now);
    if (this.cooldowns.size > 5000)
      for (const [entry, time] of this.cooldowns)
        if (now - time >= RESTRICTED_COOLDOWN_MS) this.cooldowns.delete(entry);
    await this.service.reply(message.channelId, message.id, RESTRICTED_REPLY);
  }

  /** `MessageCreate` entry: true when consumed (nothing else may handle it). */
  async handle(message: Message): Promise<boolean> {
    return (await this.handleMessage(fromDiscordMessage(message))).consumed;
  }

  /** A2 gate, in order: automated/non-guild → not consumed; linked channel; command. */
  async handleMessage(message: BoardIncomingMessage): Promise<BoardHandling> {
    const ignored = { consumed: false, eventCursor: null };
    const consumed = { consumed: true, eventCursor: null };
    if (message.automated || message.guildId === null) return ignored;
    const command = parseMinahCommand(message.content);
    const link = this.service.liveLinkForChannel(message.channelId);
    if (link) {
      if (!isOwner(message.author.id)) {
        await this.restricted(message);
        return consumed;
      }
      if (command) {
        await this.command(message, command);
        return consumed;
      }
      return {
        consumed: true,
        eventCursor: await this.forward(message, link),
      };
    }
    if (!command) return ignored;
    if (!isOwner(message.author.id)) await this.restricted(message);
    else await this.command(message, command);
    return consumed;
  }

  private async command(
    message: BoardIncomingMessage,
    command: MinahCommand,
  ): Promise<void> {
    const context = {
      channelId: message.channelId,
      messageId: message.id,
      author: boardAuthor(message),
    };
    const reply = (content: string) =>
      this.service.reply(context.channelId, context.messageId, content);
    switch (command.action) {
      case 'help':
        return reply(text.MINAH_HELP);
      case 'usage':
        return reply(text.BOARDS_USAGE);
      case 'attach': {
        if (!message.attachableChannel) return reply(text.ATTACH_BAD_CHANNEL);
        let info;
        try {
          info = await this.service.channelInfo(message.channelId);
        } catch {
          // The message arrived here, so the channel exists: Felicity cannot view it.
          return reply(text.ATTACH_MISSING_PERMISSIONS);
        }
        return this.service.attach(
          { info, messageId: context.messageId, author: context.author },
          command.ref,
          command.count,
        );
      }
      case 'detach':
        return this.service.detach(context);
      case 'status':
        return this.service.status(context);
      case 'auto':
        return this.service.setAuto(context, command.mode);
    }
  }

  /** A3: forward one owner message of an attached channel. */
  private forward(
    message: BoardIncomingMessage,
    link: BoardLinkRecord,
  ): Promise<number | null> {
    return this.service.forward(link, {
      id: message.id,
      author: boardAuthor(message),
      content: message.cleanContent,
      attachments: message.attachments,
      replyToMessageId: message.replyToMessageId,
      url: message.url,
    });
  }

  threadDeleted(threadId: string): Promise<void> {
    return this.service.threadDeleted(threadId);
  }

  channelDeleted(channelId: string): Promise<void> {
    return this.service.channelDeleted(channelId);
  }

  guildRemoved(guildId: string): Promise<void> {
    return this.service.guildRemoved(guildId);
  }
}

/** With boards disabled, only the owner learns why `!minah` does nothing (A1). */
export async function minahDisabled(message: Message): Promise<boolean> {
  if (
    message.author.bot ||
    message.webhookId ||
    message.system ||
    !message.inGuild()
  )
    return false;
  if (!parseMinahCommand(message.content)) return false;
  if (isOwner(message.author.id))
    await message.reply({
      content: text.BOARDS_DISABLED,
      allowedMentions: { parse: [], repliedUser: false },
    });
  return true;
}
