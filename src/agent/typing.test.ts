import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TypingLeases } from './typing.js';

beforeEach(() => vi.useFakeTimers({ now: 0 }));
afterEach(() => vi.useRealTimers());

function setup() {
  const pulses: number[] = [];
  const leases = new TypingLeases(async () => {
    pulses.push(Date.now());
  });
  return { pulses, leases };
}

describe('TypingLeases', () => {
  it('pulses immediately and every 8 s until the lease expires', async () => {
    const { pulses, leases } = setup();
    const result = leases.set('t', true, 20_000);
    expect(result.expiresAt).toBe(new Date(20_000).toISOString());
    await vi.advanceTimersByTimeAsync(40_000);
    expect(pulses).toEqual([0, 8000, 16_000]);
    expect(leases.isActive('t')).toBe(false);
  });

  it('renewal extends the lease without duplicate timers', async () => {
    const { pulses, leases } = setup();
    leases.set('t', true, 10_000);
    await vi.advanceTimersByTimeAsync(7000);
    leases.set('t', true, 10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pulses).toEqual([0, 8000, 16_000]);
  });

  it('caps ttl at 30 s and stops on active:false', async () => {
    const { pulses, leases } = setup();
    expect(leases.set('t', true, 999_999).expiresAt).toBe(
      new Date(30_000).toISOString(),
    );
    leases.set('t', false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(pulses).toEqual([0]);
  });

  it('re-pulses after a post, throttled to one per 2 s', async () => {
    const { pulses, leases } = setup();
    leases.set('t', true);
    leases.afterPost('t');
    leases.afterPost('t');
    await vi.advanceTimersByTimeAsync(2500);
    expect(pulses).toEqual([0, 2000]);
    leases.afterPost('t');
    await vi.advanceTimersByTimeAsync(2000);
    expect(pulses).toEqual([0, 2000, 4000]);
    leases.afterPost('other');
    expect(pulses).toHaveLength(3);
  });
});
