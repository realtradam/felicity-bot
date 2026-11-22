import { describe, expect, it } from 'vitest';
import { bearerMatches, parseTokenHash, sha256 } from './auth.js';

const token = 'test-token-not-a-secret';
const hash = sha256(token);

describe('bearer authentication', () => {
  it('accepts only the exact token', () => {
    expect(bearerMatches(`Bearer ${token}`, hash)).toBe(true);
    expect(bearerMatches(`bearer ${token}`, hash)).toBe(true);
    expect(bearerMatches(`Bearer ${token}x`, hash)).toBe(false);
    expect(bearerMatches(token, hash)).toBe(false);
    expect(bearerMatches(undefined, hash)).toBe(false);
    expect(bearerMatches('Bearer ', hash)).toBe(false);
    expect(bearerMatches(`Basic ${token}`, hash)).toBe(false);
  });

  it('never matches an empty token even if the configured hash is of the empty string', () => {
    expect(bearerMatches('Bearer', sha256(''))).toBe(false);
  });

  it('parses only 64-character hex digests', () => {
    const hex = hash.toString('hex');
    expect(parseTokenHash(hex)?.equals(hash)).toBe(true);
    expect(parseTokenHash(hex.toUpperCase())?.equals(hash)).toBe(true);
    expect(parseTokenHash(` ${hex} `)?.equals(hash)).toBe(true);
    expect(parseTokenHash(hex.slice(1))).toBeUndefined();
    expect(parseTokenHash('z'.repeat(64))).toBeUndefined();
    expect(parseTokenHash(undefined)).toBeUndefined();
  });
});
