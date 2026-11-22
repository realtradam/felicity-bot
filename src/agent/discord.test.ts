import type { Message } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { ApiError } from './http.js';
import { reactionPath, toMessageInfo } from './discord.js';

describe('reactionPath', () => {
  it('normalizes custom emoji and URL-encodes Unicode', () => {
    expect(reactionPath('<:blob:123456789012345678>')).toBe(
      'blob:123456789012345678',
    );
    expect(reactionPath('<a:dance:123456789012345678>')).toBe(
      'dance:123456789012345678',
    );
    expect(reactionPath('blob:123456789012345678')).toBe(
      'blob:123456789012345678',
    );
    expect(reactionPath('✅')).toBe('%E2%9C%85');
    expect(reactionPath('👍🏽')).toBe(encodeURIComponent('👍🏽'));
  });

  it('rejects path-like or empty input', () => {
    for (const bad of ['', '../x', 'a b', '<script>'])
      expect(() => reactionPath(bad)).toThrow(ApiError);
  });
});

describe('toMessageInfo', () => {
  it('flattens a discord.js message into plain data', () => {
    const message = {
      id: '300000000000000001',
      channelId: '200000000000000001',
      guildId: '100000000000000001',
      url: 'https://discord.com/channels/1/2/3',
      author: {
        id: '690681378718613615',
        username: 'felicity',
        globalName: null,
        bot: true,
      },
      member: { displayName: 'Felicity' },
      createdTimestamp: Date.parse('2026-11-22T10:00:00.000Z'),
      editedTimestamp: null,
      content: 'hello',
      attachments: new Map([
        [
          '1',
          {
            id: '1',
            name: 'a.png',
            url: 'https://cdn/a.png',
            contentType: 'image/png',
            size: 3,
          },
        ],
      ]),
      embeds: [{ title: 'T', description: 'x'.repeat(600), url: null }],
      reference: {
        messageId: '300000000000000000',
        channelId: '200000000000000001',
      },
      reactions: {
        cache: new Map([
          ['a', { emoji: { id: null, name: '👍' }, count: 2, me: false }],
          [
            'b',
            {
              emoji: { id: '123456789012345678', name: 'blob', animated: true },
              count: 1,
              me: true,
            },
          ],
        ]),
      },
    } as unknown as Message;
    const info = toMessageInfo(message, '690681378718613615');
    expect(info).toMatchObject({
      fromFelicity: true,
      author: { displayName: 'Felicity', bot: true },
      timestamp: '2026-11-22T10:00:00.000Z',
      attachments: [{ filename: 'a.png', contentType: 'image/png' }],
      replyTo: { messageId: '300000000000000000' },
      reactions: [
        { emoji: '👍', count: 2, me: false },
        { emoji: '<a:blob:123456789012345678>', count: 1, me: true },
      ],
    });
    expect(info.embeds[0]!.description).toHaveLength(501);
  });
});
