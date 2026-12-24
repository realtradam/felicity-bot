import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DiscordAdapter,
  UploadTooLargeError,
  uploadLimitForTier,
  uploadTimeoutMs,
} from './discord.js';

const MIB = 1024 * 1024;
let dir: string;
let requests: { url: string; body: Buffer }[];
let answer: { status: number; body: unknown; hangUp?: boolean };
let base: string;
const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    requests.push({ url: request.url ?? '', body: Buffer.concat(chunks) });
    if (answer.hangUp) return void request.socket.destroy();
    response
      .writeHead(answer.status, {
        'content-type':
          typeof answer.body === 'string' ? 'text/html' : 'application/json',
      })
      .end(
        typeof answer.body === 'string'
          ? answer.body
          : JSON.stringify(answer.body),
      );
  });
});

/** The adapter against a local stand-in for Discord's REST API. */
function adapter() {
  const channel = {
    name: 'general',
    guild: { id: '1' },
    isDMBased: () => false,
  };
  const discord = new DiscordAdapter({
    token: 'offline',
    options: { rest: { api: base } },
    guilds: { cache: new Map([['1', { premiumTier: 2 }]]) },
  } as unknown as Client);
  Object.assign(discord, {
    withMe: () => Promise.resolve({ channel }),
    messageChannel: () => channel,
  });
  return discord;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'upload-test-'));
  requests = [];
  answer = { status: 200, body: { id: '42' } };
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
afterEach(async () => {
  rmSync(dir, { recursive: true, force: true });
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function file(name: string, data: Buffer) {
  const path = join(dir, name);
  writeFileSync(path, data);
  return { name, path, size: data.length, contentType: 'video/mp4' };
}

describe('uploads to Discord', () => {
  it('streams the files unchanged with an enforced nonce', async () => {
    const data = randomBytes(300_000);
    const sent = await adapter().send('7', '', {
      nonce: 'abc',
      files: [file('a b.mp4', data), file('c.mp4', Buffer.from('second'))],
    });
    expect(sent).toEqual({
      id: '42',
      url: 'https://discord.com/channels/1/7/42',
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('/api/v10/channels/7/messages');
    const body = requests[0]!.body;
    expect(body.includes(data)).toBe(true);
    const text = body.toString('latin1');
    const payload = /name="payload_json"\r\n\r\n(.*)\r\n/.exec(text)![1]!;
    expect(JSON.parse(payload)).toEqual({
      content: '',
      allowed_mentions: { parse: [], replied_user: false },
      nonce: 'abc',
      enforce_nonce: true,
      attachments: [
        { id: 0, filename: 'a b.mp4' },
        { id: 1, filename: 'c.mp4' },
      ],
    });
    expect(text).toContain('name="files[0]"; filename="a b.mp4"');
    expect(text).toContain('Content-Type: video/mp4');
  });

  it('tells a size refusal from an unknown outcome and never repeats itself', async () => {
    const send = () =>
      adapter()
        .send('7', '', { files: [file('a.mp4', Buffer.from('x'))] })
        .catch((error: unknown) => error);
    answer = { status: 413, body: { code: 40005, message: 'too large' } };
    expect(await send()).toMatchObject({ scope: 'request', status: 502 });
    answer = { status: 413, body: '<html>' };
    expect(await send()).toBeInstanceOf(UploadTooLargeError);
    answer = { status: 400, body: { code: 50045, message: 'too large' } };
    expect(await send()).toMatchObject({ scope: 'file' });
    requests = [];
    answer = { status: 0, body: null, hangUp: true };
    const lost = await send();
    expect(lost).toBeInstanceOf(Error);
    expect((lost as { status?: number }).status).toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  it('knows the limits by boost level and allows time for large uploads', () => {
    expect([0, 1, 2, 3].map((tier) => uploadLimitForTier(tier) / MIB)).toEqual([
      20, 20, 50, 100,
    ]);
    expect(adapter().uploadLimit('1')).toBe(50 * MIB);
    expect(adapter().uploadLimit('unknown')).toBe(20 * MIB);
    expect(uploadTimeoutMs(55 * MIB)).toBe(170_000);
  });
});
