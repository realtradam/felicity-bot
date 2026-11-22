import { createHash, timingSafeEqual } from 'node:crypto';

export function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Parse a configured hex digest; undefined unless it is exactly 64 hex characters. */
export function parseTokenHash(hex: string | undefined): Buffer | undefined {
  const value = hex?.trim();
  if (!value || !/^[0-9a-f]{64}$/i.test(value)) return undefined;
  return Buffer.from(value.toLowerCase(), 'hex');
}

/**
 * Constant-time bearer check. The presented token is always hashed (even when the header is
 * malformed) so timing does not reveal which part of the check failed. Never log the header.
 */
export function bearerMatches(
  header: string | undefined,
  expected: Buffer,
): boolean {
  const match = /^Bearer[ \t]+([^\s]+)[ \t]*$/i.exec(header ?? '');
  const presented = sha256(match?.[1] ?? '');
  return timingSafeEqual(presented, expected) && Boolean(match);
}
