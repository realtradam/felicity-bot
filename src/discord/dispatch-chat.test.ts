import { ChannelType } from 'discord.js';
import type { Message } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatService } from '../agent/chats.js';
import { CHANNEL, FakeDiscord, GUILD } from '../agent/fake-discord.fixture.js';
import { OWNER_ID } from '../agent/owner.js';
import { Pacer } from '../agent/pacer.js';
import { AgentStore } from '../agent/store.js';
import { TypingLeases } from '../agent/typing.js';
import {
  DispatchChat,
  dispatchDisabled,
  parseDispatchCommand,
} from './dispatch-chat.js';

const ALICE = '500000000000000001';
const BOB = '500000000000000002';
const BOT_USER = '500000000000000003';
const OFFLINE = 'Dispatch is offline — your message was not sent.';
const RESTRICTED =
  "Restricted mode is currently enabled, so I'll only listen to messages from my owner.";

let discord: FakeDiscord;
let store: AgentStore;
let chats: ChatService;
let typing: TypingLeases;
let clock: number;
let chat: DispatchChat;
let messageId = 0;

beforeEach(() => {
  discord = new FakeDiscord();
  store = new AgentStore(':memory:');
  const pacer = new Pacer({ spacingMs: 0, globalPerSecond: 1000 });
  typing = new TypingLeases(async () => {});
  clock = 1_000_000;
  chats = new ChatService({
    store,
    discord,
    pacer,
    typing,
    logger: { warn: () => {} },
    now: () => clock,
  });
  chat = new DispatchChat(chats, () => clock);
});

afterEach(() => {
  typing.close();
  store.close();
});

function message(
  content: string,
  options: {
    author?: string;
    channelId?: string;
    channelType?: ChannelType;
    bot?: boolean;
    attachments?: { name: string; url: string; contentType: string }[];
    mentions?: { id: string; bot: boolean }[];
  } = {},
) {
  const authorId = options.author ?? OWNER_ID;
  const reply = vi.fn();
  const mentioned = new Map(
    (options.mentions ?? []).map((user) => [user.id, user]),
  );
  return {
    id: String(400000000000000000n + BigInt(++messageId)),
    content,
    author: {
      id: authorId,
      username: authorId === OWNER_ID ? 'owner' : `user${authorId.slice(-1)}`,
      globalName: null,
      bot: options.bot ?? false,
    },
    member: null,
    webhookId: null,
    inGuild: () => true,
    guildId: GUILD,
    channelId: options.channelId ?? CHANNEL,
    channel: { type: options.channelType ?? ChannelType.GuildText },
    attachments: new Map(
      (options.attachments ?? []).map((attachment, index) => [
        String(index),
        { id: String(index), size: 10, ...attachment },
      ]),
    ),
    reference: null,
    mentions: { users: mentioned },
    client: { users: { cache: new Map() } },
    reply,
  } as unknown as Message;
}

async function goOnline() {
  await chats.poll(undefined, 0, 1, new AbortController().signal);
}

function sentTexts(channelId?: string) {
  return discord
    .ops('send')
    .filter((call) => !channelId || call.channelId === channelId)
    .map((call) => call.args[0] as string);
}

function events(kind?: string) {
  return store.events(0, 100).filter((event) => !kind || event.kind === kind);
}

async function openThread() {
  await goOnline();
  await chat.handle(message('!dispatch open 1e79 5'));
  const open = events('chat.open').at(-1);
  const result = await chats.bind(open!.cursor, {
    conversationId: 'conv-1',
    model: 'm',
    cwd: '/x',
  });
  return result.chat.threadId;
}

describe('parseDispatchCommand', () => {
  it('parses every subcommand', () => {
    expect(parseDispatchCommand('!dispatch')).toEqual({ action: 'help' });
    expect(parseDispatchCommand('!Dispatch open 1e79b923')).toEqual({
      action: 'open',
      ref: '1e79b923',
      count: 20,
    });
    expect(parseDispatchCommand('!dispatch open 1e79 150')).toMatchObject({
      count: 150,
    });
    expect(parseDispatchCommand('!dispatch stop')).toEqual({ action: 'stop' });
    expect(parseDispatchCommand('!dispatch close')).toEqual({
      action: 'close',
    });
    expect(
      parseDispatchCommand(`!dispatch allow <@${ALICE}> <@!${BOB}> ${ALICE}`),
    ).toEqual({ action: 'allow', userIds: [ALICE, BOB] });
    expect(parseDispatchCommand(`!dispatch revoke <@${ALICE}>`)).toEqual({
      action: 'revoke',
      userIds: [ALICE],
    });
  });

  it('rejects malformed input and ignores other prefixes', () => {
    expect(parseDispatchCommand('!dispatchx')).toBeUndefined();
    expect(parseDispatchCommand('hello !dispatch')).toBeUndefined();
    for (const bad of [
      '!dispatch open abc',
      '!dispatch open 1e79 lots',
      '!dispatch open 1e79 5 extra',
      '!dispatch allow',
      '!dispatch allow alice',
      '!dispatch stop now',
      '!dispatch frobnicate',
    ])
      expect(parseDispatchCommand(bad)?.action).toBe('invalid');
  });
});

describe('restricted mode and commands outside threads', () => {
  it('gives non-owners one canned reply per cooldown and emits nothing', async () => {
    await goOnline();
    expect(
      await chat.handle(message('!dispatch open 1e79', { author: ALICE })),
    ).toBe(true);
    expect(
      await chat.handle(message('!dispatch open 1e79', { author: ALICE })),
    ).toBe(true);
    expect(sentTexts()).toEqual([RESTRICTED]);
    clock += 5 * 60 * 1000;
    await chat.handle(message('!dispatch', { author: ALICE }));
    expect(sentTexts()).toEqual([RESTRICTED, RESTRICTED]);
    expect(events()).toHaveLength(0);
  });

  it('leaves ordinary messages and bots to the other handlers', async () => {
    expect(await chat.handle(message('!help'))).toBe(false);
    expect(await chat.handle(message('!dispatch', { bot: true }))).toBe(false);
  });

  it('answers offline instead of emitting while the bridge is away', async () => {
    await chat.handle(message('!dispatch open 1e79'));
    expect(sentTexts()).toEqual([OFFLINE]);
    expect(events()).toHaveLength(0);
  });

  it('emits chat.open for the owner when online, only in text channels', async () => {
    await goOnline();
    await chat.handle(
      message('!dispatch open 1e79', { channelType: ChannelType.PublicThread }),
    );
    expect(sentTexts()[0]).toMatch(/text channel/);
    const command = message('!dispatch open 1e79 500');
    await chat.handle(command);
    const [event] = events('chat.open');
    expect(event).toMatchObject({
      channelId: CHANNEL,
      sourceMessageId: command.id,
      data: {
        conversationRef: '1e79',
        count: 300,
        requestedCount: 500,
        clamped: true,
        author: { id: OWNER_ID, isOwner: true },
      },
    });
  });

  it('explains thread-only commands', async () => {
    await chat.handle(message('!dispatch stop'));
    expect(sentTexts()).toEqual([
      'Use !dispatch stop inside an open Dispatch chat thread.',
    ]);
  });
});

describe('chat threads', () => {
  it('forwards every owner message, including other bot commands and images', async () => {
    const threadId = await openThread();
    expect(chat.isChatThread(threadId)).toBe(true);
    const sent = message('!help please', {
      channelId: threadId,
      attachments: [
        {
          name: 'a.png',
          url: 'https://cdn.discordapp.com/a.png',
          contentType: 'image/png',
        },
        {
          name: 'b.txt',
          url: 'https://cdn.discordapp.com/b.txt',
          contentType: 'text/plain',
        },
      ],
    });
    expect(await chat.handle(sent)).toBe(true);
    const [event] = events('chat.message');
    expect(event).toMatchObject({
      threadId,
      channelId: threadId,
      conversationId: 'conv-1',
      sourceMessageId: sent.id,
      data: {
        content: '!help please',
        author: { id: OWNER_ID, isOwner: true },
        replyTo: null,
      },
    });
    expect(
      (event!.data.attachments as { isImage: boolean }[]).map((a) => a.isImage),
    ).toEqual([true, false]);
  });

  it('consumes !minah in a chat thread, so board commands never run there', async () => {
    const threadId = await openThread();
    for (const content of [
      '!minah board attach i_ab12/t/b',
      '!minah board status',
    ]) {
      expect(await chat.handle(message(content, { channelId: threadId }))).toBe(
        true,
      );
      expect(
        await chat.handle(
          message(content, { channelId: threadId, author: ALICE }),
        ),
      ).toBe(true);
    }
    expect(events('chat.message').map((event) => event.data.content)).toEqual([
      '!minah board attach i_ab12/t/b',
      '!minah board status',
    ]);
  });

  it('replies offline in the thread when the bridge stopped polling', async () => {
    const threadId = await openThread();
    clock += 36_000;
    await chat.handle(message('hello', { channelId: threadId }));
    expect(sentTexts(threadId).at(-1)).toBe(OFFLINE);
    expect(events('chat.message')).toHaveLength(0);
  });

  it('lets the owner allow and revoke participants by mention', async () => {
    const threadId = await openThread();
    await chat.handle(
      message('hi from alice', { author: ALICE, channelId: threadId }),
    );
    expect(sentTexts(threadId).at(-1)).toBe(RESTRICTED);
    expect(events('chat.message')).toHaveLength(0);

    await chat.handle(
      message(`!dispatch allow <@${ALICE}> <@${BOT_USER}> <@${OWNER_ID}>`, {
        channelId: threadId,
        mentions: [
          { id: ALICE, bot: false },
          { id: BOT_USER, bot: true },
        ],
      }),
    );
    expect(sentTexts(threadId).at(-1)).toBe(
      [
        `<@${ALICE}> can now chat here. Their messages go to Dispatch.`,
        `<@${BOT_USER}> is a bot and can't be allowed.`,
        `<@${OWNER_ID}> is my owner and is always allowed.`,
      ].join('\n'),
    );
    expect(
      chats.apiChat(store.chat(threadId)!).participants.map((p) => p.id),
    ).toEqual([ALICE]);

    await chat.handle(
      message('hi again', { author: ALICE, channelId: threadId }),
    );
    const [event] = events('chat.message');
    expect(event!.data.author).toEqual({
      id: ALICE,
      username: 'user1',
      displayName: 'user1',
      isOwner: false,
    });

    await chat.handle(
      message('!dispatch stop', { author: ALICE, channelId: threadId }),
    );
    expect(events('chat.stop')[0]!.data.author).toMatchObject({
      id: ALICE,
      isOwner: false,
    });

    for (const command of ['!dispatch close', `!dispatch allow <@${BOB}>`])
      await chat.handle(
        message(command, { author: ALICE, channelId: threadId }),
      );
    expect(sentTexts(threadId).slice(-2)).toEqual([
      'Only my owner can do that.',
      'Only my owner can do that.',
    ]);
    expect(store.chat(threadId)?.status).toBe('open');

    await chat.handle(
      message('!dispatch participants', { author: ALICE, channelId: threadId }),
    );
    expect(sentTexts(threadId).at(-1)).toBe(
      `Owner: <@${OWNER_ID}>\nAllowed: <@${ALICE}>`,
    );

    await chat.handle(
      message(`!dispatch revoke <@${ALICE}>`, { channelId: threadId }),
    );
    expect(sentTexts(threadId).at(-1)).toBe(
      `<@${ALICE}> can no longer chat here.`,
    );
    await chat.handle(
      message('still here?', { author: ALICE, channelId: threadId }),
    );
    expect(events('chat.message')).toHaveLength(1);
  });

  it('closes with the ❌ prompt, then ignores the thread until the owner deletes it', async () => {
    const threadId = await openThread();
    const close = message('!dispatch close', { channelId: threadId });
    await chat.handle(close);
    expect(sentTexts(threadId).at(-1)).toBe(
      '-# Relay stopped. The Dispatch conversation is still open. React ❌ to delete this thread.',
    );
    const [closeEvent] = events('chat.close');
    expect(closeEvent).toMatchObject({
      threadId,
      sourceMessageId: close.id,
      data: { reason: 'command', author: { isOwner: true } },
    });
    const prompt = store.chat(threadId)!.deletePromptMessageId!;
    expect(discord.ops('react').at(-1)!.args).toEqual([prompt, '❌']);

    const sends = discord.ops('send').length;
    expect(await chat.handle(message('anyone?', { channelId: threadId }))).toBe(
      true,
    );
    expect(
      await chat.handle(message('me?', { author: ALICE, channelId: threadId })),
    ).toBe(true);
    expect(discord.ops('send')).toHaveLength(sends);
    expect(events('chat.message')).toHaveLength(0);

    expect(await chat.onReaction(prompt, ALICE, '❌')).toBe(false);
    expect(await chat.onReaction(prompt, OWNER_ID, '👍')).toBe(false);
    expect(await chat.onReaction(prompt, OWNER_ID, '❌')).toBe(true);
    expect(discord.deletedThreads).toEqual([threadId]);
  });

  it('closes silently and tells the bridge when Discord deletes the thread', async () => {
    const threadId = await openThread();
    chat.threadDeleted(threadId);
    expect(store.chat(threadId)?.closeReason).toBe('thread_deleted');
    expect(events('chat.close')[0]).toMatchObject({
      sourceMessageId: null,
      data: { reason: 'thread_deleted' },
    });
    const other = await openThread();
    chat.channelDeleted(CHANNEL);
    expect(store.chat(other)?.closeReason).toBe('channel_deleted');
  });
});

describe('dispatchDisabled', () => {
  it('tells only the owner that the feature is off', async () => {
    const owner = message('!dispatch open 1e79');
    expect(await dispatchDisabled(owner)).toBe(true);
    expect(owner.reply).toHaveBeenCalledOnce();
    const other = message('!dispatch open 1e79', { author: ALICE });
    expect(await dispatchDisabled(other)).toBe(true);
    expect(other.reply).not.toHaveBeenCalled();
    expect(await dispatchDisabled(message('!help'))).toBe(false);
  });
});
