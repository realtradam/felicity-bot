import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { BoardStore } from './store.js';

/** IMG-D1: the only MIME types treated as images (SVG and everything else are files). */
export const IMAGE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
];
/** Videos a board post may carry to Discord (never stored from Discord). */
export const VIDEO_TYPES = ['video/mp4', 'video/webm', 'video/quicktime'];
/** Images downloaded from Discord for a board (inbound only). */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** Upper bound of one staged file; the server's own Discord limit is checked too. */
export const MAX_STAGED_BYTES = 100 * 1024 * 1024;
export const MAX_FILES_PER_POST = 10;
/** Files per Discord message. */
export const DISCORD_MESSAGE_FILES = 10;
/**
 * Discord documents 25 MiB per create-message request. Used only after Discord refused a
 * larger message; 64 KiB are kept for the multipart envelope.
 */
export const DISCORD_REQUEST_BYTES = 25 * 1024 * 1024 - 64 * 1024;
/** IMG-A: `SUM(size)` over `board_files` (inbound + staged). */
export const STORAGE_CAP_BYTES = 2 * 1024 * 1024 * 1024;
export const DOWNLOAD_TIMEOUT_MS = 30_000;
/** Production download origins (A3 / IMG-A); the harness passes its own. */
export const DISCORD_CDN_ORIGINS = [
  'https://cdn.discordapp.com',
  'https://media.discordapp.net',
];

export type StoreError =
  'not_image' | 'too_large' | 'download_failed' | 'storage_full';

/** `image/PNG; charset=…` → `image/png` when it is one of IMG-D1's types. */
export function imageType(contentType: string | null | undefined) {
  const base = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  return IMAGE_TYPES.includes(base) ? base : undefined;
}

/** A type that may be staged for a post: IMG-D1's images plus the video types. */
export function stagedType(contentType: string | null | undefined) {
  const base = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  return imageType(base) ?? (VIDEO_TYPES.includes(base) ? base : undefined);
}

export type DownloadResult =
  | { ok: true; data: Buffer }
  | { ok: false; error: 'too_large' | 'download_failed' };

/** Streamed download that gives up past `maxBytes` or after 30 s; never follows redirects. */
export async function downloadImage(
  download: typeof fetch,
  url: string,
  maxBytes: number,
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
): Promise<DownloadResult> {
  let response: Response;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    response = await download(url, { signal, redirect: 'error' });
  } catch {
    return { ok: false, error: 'download_failed' };
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, error: 'download_failed' };
  }
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > maxBytes) {
    await response.body.cancel().catch(() => {});
    return { ok: false, error: 'too_large' };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) return { ok: false, error: 'too_large' };
      chunks.push(chunk.value);
    }
  } catch {
    return { ok: false, error: 'download_failed' };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return { ok: true, data: Buffer.concat(chunks) };
}

/**
 * The `DATA_DIR/board-files` tree: inbound images (`in/<eventUuid>/<attachmentId>`) and
 * staged outbound images and videos (`out/<linkId>/<seq>/<index>`). Rows in `board_files` are the
 * index; every relative path is built from validated ids only.
 */
export class BoardFiles {
  constructor(
    readonly root: string,
    private readonly store: BoardStore,
    readonly capBytes = STORAGE_CAP_BYTES,
  ) {}

  /** True when `bytes` more (minus `replacing`) still fit under the cap. */
  hasRoom(bytes: number, replacing = 0): boolean {
    return this.store.fileBytes() - replacing + bytes <= this.capBytes;
  }

  async write(path: string, data: Buffer): Promise<void> {
    const full = join(this.root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, data);
  }

  read(path: string): Promise<Buffer> {
    return readFile(join(this.root, path));
  }

  /** Absolute path, for uploads that stream from disk. */
  fullPath(path: string): string {
    return join(this.root, path);
  }

  /**
   * Stream a request body to `path` without holding it in memory. It is written next to
   * the target and renamed, so a broken upload never replaces an earlier one.
   */
  async receive(
    path: string,
    stream: Readable,
    expected: number,
  ): Promise<string> {
    const full = join(this.root, path);
    const part = `${full}.${randomUUID()}.part`;
    const hash = createHash('sha256');
    let size = 0;
    await mkdir(dirname(full), { recursive: true });
    try {
      await pipeline(
        stream,
        async function* (source: AsyncIterable<Buffer>) {
          for await (const chunk of source) {
            size += chunk.length;
            hash.update(chunk);
            yield chunk;
          }
        },
        createWriteStream(part),
      );
      if (size !== expected) throw new Error('incomplete upload');
      await rename(part, full);
    } catch (error) {
      await rm(part, { force: true });
      await this.removeEmptyParents(full);
      throw error;
    }
    return hash.digest('hex');
  }

  /** Delete files and rows, then empty parent directories up to the root. */
  async remove(paths: string[]): Promise<void> {
    if (!paths.length) return;
    this.store.deleteFiles(paths);
    for (const path of paths) {
      await rm(join(this.root, path), { force: true });
      await this.removeEmptyParents(join(this.root, path));
    }
  }

  private async removeEmptyParents(full: string): Promise<void> {
    let dir = dirname(full);
    while (dir.startsWith(this.root + sep) && dir !== this.root) {
      try {
        await rmdir(dir);
      } catch {
        return; // not empty (or already gone)
      }
      dir = dirname(dir);
    }
  }

  /** Startup: drop files without rows and rows without files. */
  async sweepOrphans(): Promise<void> {
    const rows = new Set(this.store.allFiles().map((file) => file.path));
    const onDisk = new Set<string>();
    for (const full of await walk(this.root)) {
      const path = relative(this.root, full).split(sep).join('/');
      if (rows.has(path)) onDisk.add(path);
      else {
        await rm(full, { force: true });
        await this.removeEmptyParents(full);
      }
    }
    const missing = [...rows].filter((path) => !onDisk.has(path));
    if (missing.length) this.store.deleteFiles(missing);
  }
}

async function walk(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full)));
    else files.push(full);
  }
  return files;
}
