interface Lease {
  expiresAt: number;
  lastPulse: number;
  interval?: ReturnType<typeof setInterval> | undefined;
  deferred?: ReturnType<typeof setTimeout> | undefined;
}

export interface TypingOptions {
  intervalMs?: number;
  /** Minimum gap between post-triggered pulses. */
  postThrottleMs?: number;
  now?: () => number;
}

export const MAX_TYPING_TTL_MS = 30_000;

/**
 * Typing leases (§3.7). The bridge renews `{active, ttlMs ≤ 30 s}` every ~10 s; Felicity pulses
 * Discord's indicator every ~8 s while valid and right after each post (a bot post clears it).
 * If the bridge dies, the lease simply expires.
 */
export class TypingLeases {
  private readonly leases = new Map<string, Lease>();
  private readonly intervalMs: number;
  private readonly postThrottleMs: number;
  private readonly now: () => number;

  constructor(
    private readonly pulse: (channelId: string) => Promise<void>,
    options: TypingOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? 8000;
    this.postThrottleMs = options.postThrottleMs ?? 2000;
    this.now = options.now ?? Date.now;
  }

  isActive(channelId: string): boolean {
    const lease = this.leases.get(channelId);
    return Boolean(lease && lease.expiresAt > this.now());
  }

  set(channelId: string, active: boolean, ttlMs = MAX_TYPING_TTL_MS) {
    if (!active) {
      this.release(channelId);
      return { channelId, active: false, expiresAt: null };
    }
    const now = this.now();
    const expiresAt = now + Math.min(ttlMs, MAX_TYPING_TTL_MS);
    let lease = this.leases.get(channelId);
    if (!lease) {
      lease = { expiresAt, lastPulse: 0 };
      this.leases.set(channelId, lease);
      this.fire(channelId, lease);
      const owned = lease;
      lease.interval = setInterval(() => {
        if (this.now() >= owned.expiresAt) this.release(channelId);
        else this.fire(channelId, owned);
      }, this.intervalMs);
      lease.interval.unref();
    } else lease.expiresAt = expiresAt;
    return {
      channelId,
      active: true,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  /** Call after Felicity posts in a channel: re-show typing if a lease is live. */
  afterPost(channelId: string): void {
    const lease = this.leases.get(channelId);
    if (!lease) return;
    if (this.now() >= lease.expiresAt) {
      this.release(channelId);
      return;
    }
    const wait = lease.lastPulse + this.postThrottleMs - this.now();
    if (wait <= 0) {
      this.fire(channelId, lease);
      return;
    }
    if (lease.deferred) return;
    lease.deferred = setTimeout(() => {
      lease.deferred = undefined;
      if (this.leases.get(channelId) === lease && this.now() < lease.expiresAt)
        this.fire(channelId, lease);
    }, wait);
    lease.deferred.unref();
  }

  private fire(channelId: string, lease: Lease) {
    lease.lastPulse = this.now();
    void this.pulse(channelId).catch(() => {});
  }

  release(channelId: string): void {
    const lease = this.leases.get(channelId);
    if (!lease) return;
    clearInterval(lease.interval);
    clearTimeout(lease.deferred);
    this.leases.delete(channelId);
  }

  close(): void {
    for (const channelId of [...this.leases.keys()]) this.release(channelId);
  }
}
