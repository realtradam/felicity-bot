import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './http.js';
import { Pacer } from './pacer.js';

beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
afterEach(() => vi.useRealTimers());

describe('Pacer', () => {
  it('runs writes in order with at least 1.1 s between them per channel', async () => {
    const pacer = new Pacer();
    const times: number[] = [];
    const order: number[] = [];
    const done = [1, 2, 3].map((n) =>
      pacer.run('thread', async () => {
        times.push(Date.now());
        order.push(n);
        return n;
      }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(await Promise.all(done)).toEqual([1, 2, 3]);
    expect(order).toEqual([1, 2, 3]);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(1100);
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(1100);
  });

  it('does not delay other channels', async () => {
    const pacer = new Pacer();
    const times = new Map<string, number>();
    void pacer.run('a', async () => times.set('a1', Date.now()));
    void pacer.run('a', async () => times.set('a2', Date.now()));
    void pacer.run('b', async () => times.set('b1', Date.now()));
    await vi.advanceTimersByTimeAsync(3000);
    expect(times.get('b1')! - times.get('a1')!).toBeLessThan(100);
    expect(times.get('a2')! - times.get('a1')!).toBeGreaterThanOrEqual(1100);
  });

  it('caps operations globally per rolling second', async () => {
    const pacer = new Pacer({ globalPerSecond: 3 });
    const times: number[] = [];
    const all = Array.from({ length: 6 }, (_, n) =>
      pacer.run(`channel-${n}`, async () => times.push(Date.now())),
    );
    await vi.advanceTimersByTimeAsync(3000);
    await Promise.all(all);
    expect(times.slice(0, 3).every((time) => time === times[0])).toBe(true);
    expect(times[3]! - times[0]!).toBeGreaterThanOrEqual(1000);
  });

  it('lets typing skip the spacing and coalesces queued pulses', async () => {
    const pacer = new Pacer();
    const calls: string[] = [];
    void pacer.run('t', async () => calls.push('post'));
    void pacer.run('t', async () => calls.push('post2'));
    const first = pacer.run('t', async () => calls.push('typing'), 'typing');
    const second = pacer.run('t', async () => calls.push('typing'), 'typing');
    expect(second).toBe(first);
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toEqual(['post', 'post2', 'typing']);
  });

  it('isolates failures and keeps the queue moving', async () => {
    const pacer = new Pacer();
    const failed = pacer.run('t', async () => {
      throw new Error('boom');
    });
    const ok = pacer.run('t', async () => 'ok');
    const settled = Promise.allSettled([failed, ok]);
    await vi.advanceTimersByTimeAsync(2000);
    const [first, second] = await settled;
    expect(first.status).toBe('rejected');
    expect(second).toEqual({ status: 'fulfilled', value: 'ok' });
  });

  it('rejects writes past the backlog limit with 429 and Retry-After', async () => {
    const pacer = new Pacer({ maxPending: 2 });
    const queued = [
      pacer.run('t', async () => 1),
      pacer.run('t', async () => 2),
    ];
    let error: unknown;
    try {
      void pacer.run('t', async () => 3);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(429);
    expect((error as ApiError).headers?.['retry-after']).toBeDefined();
    await vi.advanceTimersByTimeAsync(3000);
    await Promise.all(queued);
  });

  it('rejects queued work on close', async () => {
    const pacer = new Pacer();
    void pacer.run('t', async () => 1).catch(() => {});
    const pending = pacer.run('t', async () => 2);
    const outcome = pending.catch((error: ApiError) => error.status);
    pacer.close();
    await vi.advanceTimersByTimeAsync(2000);
    expect(await outcome).toBe(503);
  });
});
