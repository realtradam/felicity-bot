import { describe, expect, it } from 'vitest';
import { splitMessage, truncateMiddle } from './split.js';

describe('splitMessage', () => {
  it('keeps short text as one chunk', () => {
    expect(splitMessage('hello')).toEqual(['hello']);
  });

  it('splits losslessly at 2,000 characters', () => {
    const text = 'a'.repeat(4500);
    const chunks = splitMessage(text);
    expect(chunks.map((chunk) => chunk.length)).toEqual([2000, 2000, 500]);
    expect(chunks.join('')).toBe(text);
  });

  it('prefers a newline in the last quarter of a chunk', () => {
    const text = `${'a'.repeat(1800)}\n${'b'.repeat(1000)}`;
    const chunks = splitMessage(text);
    expect(chunks[0]).toBe(`${'a'.repeat(1800)}\n`);
    expect(chunks.join('')).toBe(text);
  });

  it('ignores early newlines and never splits surrogate pairs', () => {
    const text = `${'a'.repeat(100)}\n${'b'.repeat(1898)}😀${'c'.repeat(10)}`;
    const chunks = splitMessage(text);
    expect(chunks[0]!.length).toBe(1999);
    expect(chunks[1]!.startsWith('😀')).toBe(true);
    expect(chunks.join('')).toBe(text);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(2000);
  });

  it('drops a trailing whitespace-only chunk Discord would reject', () => {
    const chunks = splitMessage(`${'a'.repeat(2000)}\n\n`);
    expect(chunks).toEqual(['a'.repeat(2000)]);
  });
});

describe('truncateMiddle', () => {
  it('keeps both ends and states how much was cut', () => {
    const text = `${'x'.repeat(5000)}END`;
    const result = truncateMiddle(text, 200);
    expect(result.length).toBeLessThanOrEqual(200);
    expect(result.startsWith('xxx')).toBe(true);
    expect(result.endsWith('END')).toBe(true);
    expect(result).toMatch(/…\[4,\d{3} characters omitted\]…/);
    expect(truncateMiddle('short', 200)).toBe('short');
  });
});
