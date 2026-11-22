import { ChannelType } from 'discord.js';
import type { Message } from 'discord.js';
import type { Author, ChatService } from '../agent/chats.js';
import { DEFAULT_REPLAY, MAX_REPLAY } from '../agent/chats.js';
import {
  OFFLINE_REPLY,
  OWNER_ID,
  RESTRICTED_REPLY,
  isOwner,
} from '../agent/owner.js';
import type { ChatRecord } from '../agent/store.js';

export const RESTRICTED_COOLDOWN_MS = 5 * 60 * 1000;

export type DispatchCommand =
  | { action: 'help' }
  | { action: 'open'; ref: string; count: number }
  | { action: 'stop' | 'close' | 'participants' }
  | { action: 'allow' | 'revoke'; userIds: string[] }
  | { action: 'invalid'; usage: string };

const USAGE = {
  open: 'Usage: !dispatch open <conversation id or prefix (4+ characters)> [count 0–300]',
  allow: 'Usage: !dispatch allow @user [@user…]',
  revoke: 'Usage: !dispatch revoke @user [@user…]',
};

export const DISPATCH_HELP = [
  '### !dispatch · Dispatch chat threads (owner only)',
  `!dispatch open <id or prefix> [count] · open an existing Dispatch conversation in a new thread, replaying the last [count] messages (default ${DEFAULT_REPLAY}, max ${MAX_REPLAY})`,
  '!dispatch stop · stop the current turn (owner or allowed participants)',
  '!dispatch close · stop relaying; the Dispatch conversation stays open',
  '!dispatch allow @user · let someone chat in this thread',
  '!dispatch revoke @user · remove them again',
  '!dispatch participants · list who may chat here',
  'Restricted mode: everyone else is ignored. Every message in a chat thread goes to Dispatch.',
].join('\n');

export function parseDispatchCommand(
  content: string,
): DispatchCommand | undefined {
  const match = /^!dispatch(?=\s|$)\s*(\S+)?\s*([\s\S]*)$/i.exec(
    content.trim(),
  );
  if (!match) return undefined;
  const action = match[1]?.toLowerCase() ?? 'help';
  const args = match[2]?.trim().split(/\s+/).filter(Boolean) ?? [];
  switch (action) {
    case 'help':
      return { action: 'help' };
    case 'open': {
      const [ref, countArg, ...rest] = args;
      if (!ref || !/^[A-Za-z0-9_-]{4,128}$/.test(ref) || rest.length)
        return { action: 'invalid', usage: USAGE.open };
      if (countArg !== undefined && !/^\d{1,6}$/.test(countArg))
        return { action: 'invalid', usage: USAGE.open };
      return {
        action: 'open',
        ref,
        count: countArg === undefined ? DEFAULT_REPLAY : Number(countArg),
      };
    }
    case 'stop':
    case 'close':
    case 'participants':
      return args.length
        ? { action: 'invalid', usage: `Usage: !dispatch ${action}` }
        : { action };
    case 'allow':
    case 'revoke': {
      const userIds: string[] = [];
      for (const arg of args) {
        const id = /^(?:<@!?(\d{17,20})>|(\d{17,20}))$/.exec(arg);
        if (!id) return { action: 'invalid', usage: USAGE[action] };
        userIds.push((id[1] ?? id[2])!);
      }
      if (!userIds.length) return { action: 'invalid', usage: USAGE[action] };
      return { action, userIds: [...new Set(userIds)] };
    }
    default:
      return { action: 'invalid', usage: DISPATCH_HELP };
  }
}

function author(message: Message): Author {
  return {
    id: message.author.id,
    username: message.author.username,
    displayName:
      message.member?.displayName ??
      message.author.globalName ??
      message.author.username,
    isOwner: isOwner(message.author.id),
  };
}

const mention = (id: string) => `<@${id}>`;

/**
 * Discord side of chat threads (§3.1, §3.2): restricted mode, `!dispatch` commands and
 * forwarding. Runs before the emoji commands and AI chat; Felicity's AI never runs in a chat
 * thread.
 */
export class DispatchChat {
  private readonly cooldowns = new Map<string, number>();

  constructor(
    private readonly chats: ChatService,
    private readonly now: () => number = Date.now,
  ) {}

  /** Chat threads (open or closed) are excluded from emoji analytics and other features. */
  isChatThread(channelId: string): boolean {
    return Boolean(this.chats.chat(channelId));
  }

  private reply(message: Message, content: string) {
    return this.chats.reply(message.channelId, message.id, content);
  }

  /** Canned reply at most once per user per channel per cooldown; nothing else happens. */
  private async restricted(message: Message) {
    const key = `${message.channelId}:${message.author.id}`;
    const now = this.now();
    const last = this.cooldowns.get(key);
    if (last !== undefined && now - last < RESTRICTED_COOLDOWN_MS) return;
    this.cooldowns.set(key, now);
    if (this.cooldowns.size > 5000)
      for (const [entry, time] of this.cooldowns)
        if (now - time >= RESTRICTED_COOLDOWN_MS) this.cooldowns.delete(entry);
    await this.reply(message, RESTRICTED_REPLY);
  }

  /** Returns true when the message was consumed (it must not reach other handlers). */
  async handle(message: Message): Promise<boolean> {
    if (message.author.bot || message.webhookId || !message.inGuild())
      return false;
    const chat = this.chats.chat(message.channelId);
    const command = parseDispatchCommand(message.content);
    if (chat) {
      if (chat.status !== 'open') return true; // closed threads: ignored silently
      if (!this.chats.canParticipate(chat, message.author.id)) {
        await this.restricted(message);
        return true;
      }
      if (command) await this.command(message, command, chat);
      else await this.forward(message, chat);
      return true;
    }
    if (!command) return false;
    if (!isOwner(message.author.id)) {
      await this.restricted(message);
      return true;
    }
    await this.command(message, command, undefined);
    return true;
  }

  private async command(
    message: Message,
    command: DispatchCommand,
    chat: ChatRecord | undefined,
  ) {
    const owner = isOwner(message.author.id);
    const ownerOnly = ['open', 'close', 'allow', 'revoke', 'help', 'invalid'];
    if (!owner && ownerOnly.includes(command.action)) {
      await this.reply(
        message,
        command.action === 'help' || command.action === 'invalid'
          ? '!dispatch stop · stop the current turn\n!dispatch participants · list who may chat here'
          : 'Only my owner can do that.',
      );
      return;
    }
    switch (command.action) {
      case 'help':
        await this.reply(message, DISPATCH_HELP);
        return;
      case 'invalid':
        await this.reply(message, command.usage);
        return;
      case 'open':
        await this.open(message, command.ref, command.count, chat);
        return;
    }
    if (!chat) {
      await this.reply(
        message,
        `Use !dispatch ${command.action} inside an open Dispatch chat thread.`,
      );
      return;
    }
    switch (command.action) {
      case 'stop':
        if (!this.chats.online()) await this.reply(message, OFFLINE_REPLY);
        else this.chats.requestStop(chat, message.id, author(message));
        return;
      case 'close':
        await this.chats.closeByCommand(chat, message.id, author(message));
        return;
      case 'participants': {
        const participants = this.chats.participants(chat.threadId);
        await this.reply(
          message,
          [
            `Owner: ${mention(OWNER_ID)}`,
            participants.length
              ? `Allowed: ${participants.map((entry) => mention(entry.id)).join(', ')}`
              : 'Nobody else is allowed. Use !dispatch allow @user.',
          ].join('\n'),
        );
        return;
      }
      case 'allow':
      case 'revoke':
        await this.permissions(message, command.action, command.userIds, chat);
        return;
    }
  }

  private async permissions(
    message: Message,
    action: 'allow' | 'revoke',
    userIds: string[],
    chat: ChatRecord,
  ) {
    const lines: string[] = [];
    for (const id of userIds) {
      if (isOwner(id)) {
        lines.push(
          action === 'allow'
            ? `${mention(id)} is my owner and is always allowed.`
            : "My owner can't be revoked.",
        );
        continue;
      }
      const user =
        message.mentions?.users?.get(id) ?? message.client.users.cache.get(id);
      if (action === 'allow') {
        if (user?.bot) {
          lines.push(`${mention(id)} is a bot and can't be allowed.`);
          continue;
        }
        lines.push(
          this.chats.allow(chat.threadId, id, message.author.id)
            ? `${mention(id)} can now chat here. Their messages go to Dispatch.`
            : `${mention(id)} was already allowed.`,
        );
      } else
        lines.push(
          this.chats.revoke(chat.threadId, id)
            ? `${mention(id)} can no longer chat here.`
            : `${mention(id)} wasn't allowed.`,
        );
    }
    await this.reply(message, lines.join('\n'));
  }

  private async open(
    message: Message,
    ref: string,
    count: number,
    chat: ChatRecord | undefined,
  ) {
    const type = message.channel.type;
    if (
      chat ||
      (type !== ChannelType.GuildText && type !== ChannelType.GuildAnnouncement)
    ) {
      await this.reply(
        message,
        'Run !dispatch open in a text channel. It creates the chat thread there.',
      );
      return;
    }
    if (!this.chats.online()) {
      await this.reply(message, OFFLINE_REPLY);
      return;
    }
    this.chats.requestOpen({
      guildId: message.guildId!,
      channelId: message.channelId,
      sourceMessageId: message.id,
      author: author(message),
      conversationRef: ref,
      requestedCount: count,
    });
  }

  private async forward(message: Message, chat: ChatRecord) {
    const attachments = [...(message.attachments?.values() ?? [])].map(
      (attachment) => ({
        id: attachment.id,
        filename: attachment.name,
        url: attachment.url,
        contentType: attachment.contentType ?? null,
        size: attachment.size,
        isImage: Boolean(attachment.contentType?.startsWith('image/')),
      }),
    );
    if (!message.content.trim() && !attachments.length) return;
    if (!this.chats.online()) {
      await this.reply(message, OFFLINE_REPLY);
      return;
    }
    this.chats.forward(chat, {
      id: message.id,
      author: author(message),
      content: message.content,
      attachments,
      replyTo: message.reference?.messageId ?? null,
    });
  }

  /** Owner ❌ on a closed chat's delete prompt deletes the thread. */
  onReaction(
    messageId: string,
    userId: string,
    emoji: string | null,
  ): Promise<boolean> {
    return this.chats.deletePromptReacted(messageId, userId, emoji);
  }

  threadDeleted(threadId: string) {
    this.chats.threadDeleted(threadId);
  }

  channelDeleted(channelId: string) {
    this.chats.channelDeleted(channelId);
  }

  guildRemoved(guildId: string) {
    this.chats.guildRemoved(guildId);
  }
}

/** With the agent API disabled, only the owner learns why `!dispatch` does nothing. */
export async function dispatchDisabled(message: Message): Promise<boolean> {
  if (message.author.bot || message.webhookId || !message.inGuild())
    return false;
  if (!parseDispatchCommand(message.content)) return false;
  if (isOwner(message.author.id))
    await message.reply({
      content:
        'Dispatch chats are disabled on this deployment (AGENT_API_ENABLED is off).',
      allowedMentions: { parse: [], repliedUser: false },
    });
  return true;
}
