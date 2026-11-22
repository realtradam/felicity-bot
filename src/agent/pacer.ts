import { ApiError } from './http.js';

export type OperationKind = 'write' | 'typing';

interface Task {
  kind: OperationKind;
  run: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  promise: Promise<unknown>;
}

interface Lane {
  tasks: Task[];
  draining: boolean;
  lastWriteAt: number;
}

export interface PacerOptions {
  /** Minimum gap between writes (posts, edits, reactions) in one channel. */
  spacingMs?: number;
  /** Global cap on operations per rolling second, across all channels. */
  globalPerSecond?: number;
  /** Pending writes per channel before new writes get `429 backlogged`. */
  maxPending?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

/**
 * One ordered queue per Discord channel/thread (§3.5): writes are spaced ≥ 1.1 s apart, typing
 * pulses skip the spacing but are coalesced, and a global rolling-second cap applies to all.
 * discord.js still enforces Discord's own 429 buckets underneath.
 */
export class Pacer {
  private readonly lanes = new Map<string, Lane>();
  private recent: number[] = [];
  private closed = false;
  private readonly spacingMs: number;
  private readonly globalPerSecond: number;
  readonly maxPending: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: PacerOptions = {}) {
    this.spacingMs = options.spacingMs ?? 1100;
    this.globalPerSecond = options.globalPerSecond ?? 10;
    this.maxPending = options.maxPending ?? 100;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
  }

  pending(key: string): number {
    return (
      this.lanes.get(key)?.tasks.filter((task) => task.kind === 'write')
        .length ?? 0
    );
  }

  /** Throw `429 backlogged` unless `count` more writes fit in this channel's queue. */
  assertCapacity(key: string, count = 1): void {
    if (this.closed)
      throw new ApiError(503, 'discord_unavailable', 'Felicity is stopping');
    if (this.pending(key) + count > this.maxPending)
      throw new ApiError(
        429,
        'backlogged',
        `Too many pending Discord operations for channel ${key}; retry later`,
        undefined,
        {
          'retry-after': String(
            Math.ceil((this.spacingMs * this.maxPending) / 2000),
          ),
        },
      );
  }

  run<T>(
    key: string,
    operation: () => Promise<T>,
    kind: OperationKind = 'write',
  ): Promise<T> {
    if (kind === 'write') this.assertCapacity(key);
    if (this.closed)
      return Promise.reject(
        new ApiError(503, 'discord_unavailable', 'Felicity is stopping'),
      );
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { tasks: [], draining: false, lastWriteAt: 0 };
      this.lanes.set(key, lane);
    }
    if (kind === 'typing') {
      const queued = lane.tasks.find((task) => task.kind === 'typing');
      if (queued) return queued.promise as Promise<T>;
    }
    let resolve!: (value: unknown) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    lane.tasks.push({ kind, run: operation, resolve, reject, promise });
    if (!lane.draining) void this.drain(key, lane);
    return promise as Promise<T>;
  }

  private async drain(key: string, lane: Lane) {
    lane.draining = true;
    try {
      while (lane.tasks.length && !this.closed) {
        const task = lane.tasks[0]!;
        if (task.kind === 'write') {
          const wait = lane.lastWriteAt + this.spacingMs - this.now();
          if (wait > 0) await this.sleep(wait);
        }
        await this.acquire();
        if (this.closed) break;
        lane.tasks.shift();
        try {
          task.resolve(await task.run());
        } catch (error) {
          task.reject(error);
        } finally {
          if (task.kind === 'write') lane.lastWriteAt = this.now();
        }
      }
    } finally {
      lane.draining = false;
      if (!lane.tasks.length && this.lanes.get(key) === lane)
        this.lanes.delete(key);
    }
  }

  private async acquire() {
    for (;;) {
      const now = this.now();
      this.recent = this.recent.filter((time) => now - time < 1000);
      if (this.recent.length < this.globalPerSecond) {
        this.recent.push(now);
        return;
      }
      await this.sleep(Math.max(1, 1000 - (now - this.recent[0]!)));
    }
  }

  /** Reject everything still queued (shutdown). */
  close(): void {
    this.closed = true;
    for (const lane of this.lanes.values())
      for (const task of lane.tasks.splice(0))
        task.reject(
          new ApiError(503, 'discord_unavailable', 'Felicity is stopping'),
        );
  }
}
