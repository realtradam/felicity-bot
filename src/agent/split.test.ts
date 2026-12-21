import { describe, expect, it } from 'vitest';
import {
  splitMarkdown,
  splitMessage,
  truncateMiddle,
  type SplitPart,
} from './split.js';

/** The pre-markdown splitter, kept as the reference for text without markdown. */
function plainSplit(text: string, max = 2000): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let end = max;
    const newline = rest.lastIndexOf('\n', max - 1);
    if (newline >= Math.floor(max * 0.75)) end = newline + 1;
    else {
      const code = rest.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
    }
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  chunks.push(rest);
  return chunks.filter((chunk, index) => index === 0 || chunk.trim() !== '');
}

const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Removes the inserted markers from one part. */
function strip(part: SplitPart): string {
  const { content, open, openAt, close, closeAt } = part;
  expect(content.slice(openAt, openAt + open.length)).toBe(open);
  expect(content.slice(closeAt, closeAt + close.length)).toBe(close);
  return (
    content.slice(0, openAt) +
    content.slice(openAt + open.length, closeAt) +
    content.slice(closeAt + close.length)
  );
}

/** Invariants every split must keep; returns the parts. */
function checked(text: string, max: number): SplitPart[] {
  const parts = splitMarkdown(text, max);
  for (const part of parts) {
    expect(part.content.length).toBeLessThanOrEqual(max);
    if (text) expect(part.body).not.toBe('');
    expect(strip(part)).toBe(part.body);
    if (!LONE_SURROGATE.test(text))
      expect(part.content).not.toMatch(LONE_SURROGATE);
  }
  expect(parts.map((part) => part.body).join('')).toBe(text);
  for (const chunk of splitMessage(text, max)) {
    expect(chunk.length).toBeLessThanOrEqual(max);
    // Whitespace-only input comes back unchanged, as before; anything else never yields one.
    if (text.trim()) expect(chunk.trim()).not.toBe('');
  }
  return parts;
}

/**
 * Reference for how Discord pairs backticks (its codeBlock and inlineCode rules, tried at
 * every unescaped backtick, code block first; see split.ts). One class per character:
 * B in a ``` code block, I in inline code, T text.
 */
function discordCode(text: string): string {
  const classes: string[] = new Array<string>(text.length).fill('T');
  for (let i = 0; i < text.length;) {
    if (text[i] === '\\') {
      i += i + 1 < text.length && /[^0-9A-Za-z\s]/.test(text[i + 1]!) ? 2 : 1;
      continue;
    }
    if (text[i] !== '`') {
      i++;
      continue;
    }
    const rest = text.slice(i);
    const block = /^```(?:([a-z0-9_+\-.#]+?)\n)?\n*([^\n][^]*?)\n*```/i.exec(
      rest,
    );
    const match = block ?? /^(`+)([\s\S]*?[^`])\1(?!`)/.exec(rest);
    if (!match) {
      i++;
      continue;
    }
    classes.fill(block ? 'B' : 'I', i, i + match[0].length);
    i += match[0].length;
  }
  return classes.join('');
}

/** Contents of the ``` code blocks Discord sees in a message. */
function codeBlocks(text: string): string[] {
  const classes = discordCode(text);
  const blocks: string[] = [];
  for (const match of classes.matchAll(/B+/g)) {
    const found = /^```(?:([a-z0-9_+\-.#]+?)\n)?\n*([^\n][^]*?)\n*```$/i.exec(
      text.slice(match.index, match.index + match[0].length),
    );
    if (found) blocks.push(found[2]!);
  }
  return blocks;
}

/**
 * Every non-whitespace character of the original is in the same kind of code (or text)
 * in its chunk as Discord would show it in the unsplit text.
 */
function expectSameCode(text: string, parts: SplitPart[]): void {
  const original = discordCode(text);
  let offset = 0;
  const mismatches: string[] = [];
  parts.forEach((part, index) => {
    const chunk = discordCode(part.content);
    const added = (at: number) =>
      (at >= part.openAt && at < part.openAt + part.open.length) ||
      (at >= part.closeAt && at < part.closeAt + part.close.length);
    let body = 0;
    for (let at = 0; at < part.content.length; at++) {
      if (added(at)) continue;
      const char = part.content[at]!;
      if (!/\s/.test(char) && chunk[at] !== original[offset + body])
        mismatches.push(
          `chunk ${index} char ${JSON.stringify(char)} at ${offset + body}: ${chunk[at]} vs ${original[offset + body]}`,
        );
      body++;
    }
    offset += part.body.length;
  });
  expect(mismatches, JSON.stringify(parts.map((p) => p.content))).toEqual([]);
}

/** Deterministic PRNG for the property tests. */
function random(seed: number): () => number {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x80000000;
  };
}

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

  it('splits text without markdown exactly as the plain splitter', () => {
    const next = random(7);
    const alphabet = ['a', 'b', ' ', '\n', '😀', 'é', '.', '-'];
    for (let round = 0; round < 200; round++) {
      const length = Math.floor(next() * 6000);
      let text = '';
      for (let i = 0; i < length; i++)
        text += alphabet[Math.floor(next() * alphabet.length)];
      const max = round % 2 ? 2000 : 50 + Math.floor(next() * 200);
      const plain = plainSplit(text, max);
      if (plain.some((chunk) => chunk.trim() === '') && plain.length > 1)
        continue;
      expect(splitMessage(text, max)).toEqual(plain);
    }
  });
});

describe('splitMessage markdown', () => {
  const codeLines = (count: number) =>
    Array.from({ length: count }, (_, i) => `const value${i} = ${i};\n`).join(
      '',
    );

  it('closes and reopens a fenced code block with its language across 2 chunks', () => {
    const text = `Result:\n\`\`\`ts\n${codeLines(12)}\`\`\`\ndone`;
    const parts = checked(text, 200);
    const chunks = splitMessage(text, 200);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.startsWith('Result:\n```ts\n')).toBe(true);
    expect(chunks[0]!.endsWith('\n```')).toBe(true);
    expect(parts[0]!.close).toBe('```');
    expect(chunks[1]!.startsWith('```ts\nconst value')).toBe(true);
    expect(parts[1]!.open).toBe('```ts\n');
    expect(chunks[1]!.endsWith('```\ndone')).toBe(true);
  });

  it('carries a fenced code block across 3 chunks', () => {
    const text = `\`\`\`python\n${codeLines(25)}\`\`\``;
    const parts = checked(text, 200);
    expect(parts).toHaveLength(3);
    expect(parts[0]!.content.endsWith('\n```')).toBe(true);
    expect(parts[1]!.content.startsWith('```python\n')).toBe(true);
    expect(parts[1]!.content.endsWith('\n```')).toBe(true);
    expect(parts[2]!.content.startsWith('```python\n')).toBe(true);
    // Splits fall on the code's own newlines, so no line is broken.
    for (const part of parts)
      expect(part.body.endsWith('\n') || part === parts[2]).toBe(true);
  });

  it('adds a newline before the closing fence when a code line must be cut', () => {
    const text = `\`\`\`\n${'x'.repeat(300)}\n\`\`\``;
    const parts = checked(text, 120);
    expect(parts[0]!.close).toBe('\n```');
    expect(parts[1]!.open).toBe('```\n');
    expect(parts[1]!.content.startsWith('```\nxxx')).toBe(true);
    expectSameCode(text, parts);
  });

  it('treats ~~~ as text, since Discord has no ~~~ code blocks', () => {
    const text = `~~~\n${'x '.repeat(150)}\n~~~`;
    for (const part of checked(text, 120)) {
      expect(part.open).toBe('');
      expect(part.close).toBe('');
    }
  });

  // Live bug: Discord paired a mid-sentence ``` with the opening fence of the real block.
  const postLines = Array.from(
    { length: 30 },
    (_, i) => `/* step ${i} */ buffer[${i}] = mix(buffer[${i}], key);\n`,
  ).join('');
  const intro = `${'The splitter keeps code fences balanced across messages. '.repeat(10)}\n`;

  it('pairs a mid-line ``` with the next ``` as Discord does (long post)', () => {
    const text = `${intro}It closes in part 1 and reopens as \`\`\`c in part 2.\n\`\`\`c\n${postLines}\`\`\`\nThat is all.`;
    expect(text.length).toBeGreaterThan(2000);
    const parts = checked(text, 2000);
    expect(parts).toHaveLength(2);
    // The boundary is inside the 30-line block, which Discord shows as text, not code:
    // no code markers are added (Discord's `*/ … /*` italics are carried over as such).
    expect(parts[0]!.body).toContain('/* step 0 */');
    expect(parts[1]!.body).toContain('/* step 29 */');
    for (const part of parts) {
      expect(part.open).not.toContain('`');
      expect(part.close).not.toContain('`');
    }
    // Chunk 1: the mid-line ``` pairs with the block's opener; the code is " c in part 2."
    expect(codeBlocks(text)).toEqual(['c in part 2.']);
    expect(codeBlocks(parts[0]!.content)).toEqual(['c in part 2.']);
    // Chunk 2: the block's closing ``` has no partner, as in the unsplit text.
    expect(codeBlocks(parts[1]!.content)).toEqual([]);
    expectSameCode(text, parts);
  });

  it('reopens the real block with its language when the mid-line ``` is closed', () => {
    const text = `${intro}It closes in part 1 and reopens as \`\`\`c\`\`\` in part 2.\n\`\`\`c\n${postLines}\`\`\`\nThat is all.`;
    const parts = checked(text, 2000);
    expect(parts).toHaveLength(2);
    expect(parts[0]!.close).toBe('```');
    expect(parts[0]!.content.endsWith('\n```')).toBe(true);
    expect(parts[1]!.open).toBe('```c\n');
    const first = codeBlocks(parts[0]!.content);
    const second = codeBlocks(parts[1]!.content);
    expect(first[0]).toBe('c');
    expect(first[1]!.startsWith('/* step 0 */')).toBe(true);
    expect(second).toHaveLength(1);
    expect(`${first[1]}\n${second[0]}\n`).toBe(postLines);
    expectSameCode(text, parts);
  });

  it('closes and reopens inline ```code``` on one line across a boundary', () => {
    const command = 'npm run build -- --filter app --watch '.repeat(4).trim();
    const text = `Run \`\`\`${command}\`\`\` to rebuild.`;
    const parts = checked(text, 80);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0]!.close).toBe('\n```');
    expect(parts[1]!.open).toBe('```\n');
    expect(parts.at(-1)!.content.endsWith('``` to rebuild.')).toBe(true);
    const pieces = parts.flatMap((part) => codeBlocks(part.content));
    expect(pieces).toHaveLength(parts.length);
    expect(pieces.join('')).toBe(command);
    expectSameCode(text, parts);
  });

  it('prefers splitting before a code block over splitting inside it', () => {
    const text = `${'word '.repeat(240)}\n\`\`\`\n${codeLines(80)}\`\`\``;
    const parts = checked(text, 2000);
    expect(parts[0]!.body).toBe(`${'word '.repeat(240)}\n`);
    expect(parts[0]!.close).toBe('');
  });

  for (const marker of ['**', '*', '_', '__', '~~', '||', '`']) {
    it(`closes and reopens ${marker} across a boundary`, () => {
      const words = 'alpha beta gamma delta epsilon zeta eta theta iota kappa';
      const text = `Intro ${marker}${words}${marker} outro.`;
      const parts = checked(text, 40);
      expect(parts.length).toBeGreaterThan(1);
      expect(parts[0]!.close).toBe(marker);
      // The closing marker hugs the last word (Discord ignores `word **`).
      const first = parts[0]!.content.trimEnd();
      expect(first.endsWith(marker)).toBe(true);
      expect(first.at(-marker.length - 1)).toMatch(/[a-z]/);
      expect(parts[1]!.open).toBe(marker);
      expect(parts[1]!.content.trimStart()).toBe(
        `${marker}${parts[1]!.body.trimStart()}`,
      );
      expect(parts.at(-1)!.content.endsWith(`${marker} outro.`)).toBe(true);
    });
  }

  it('closes nested markers innermost first and reopens outermost first', () => {
    const text = `**bold ||spoiler ${'words '.repeat(12)}end|| tail**`;
    const parts = checked(text, 50);
    expect(parts[0]!.close).toBe('||**');
    expect(parts[1]!.open).toBe('**||');
    const nested = `**bold *italic ${'words '.repeat(12)}end* tail**`;
    const nestedParts = checked(nested, 50);
    expect(nestedParts[0]!.close).toBe('***');
    expect(nestedParts[0]!.content).toMatch(/^\*\*bold \*italic .*\S\*\*\*$/);
    expect(nestedParts[1]!.open).toBe('***');
  });

  it('ignores formatting markers inside code', () => {
    const fenced = `\`\`\`\n**not bold ${'x '.repeat(60)}\n_still code ${'y '.repeat(60)}\n\`\`\``;
    for (const part of checked(fenced, 100)) {
      expect(part.open.replace(/`/g, '').trim()).toBe('');
      expect(part.close.replace(/`/g, '').trim()).toBe('');
    }
    const inline = `\`a ** b ${'c '.repeat(40)} _ d\` and more`;
    const parts = checked(inline, 50);
    expect(parts[0]!.close).toBe('`');
    expect(parts[1]!.open).toBe('`');
  });

  it('does not close or reopen unpaired or escaped markers', () => {
    const texts = [
      `2 * 3 = 6 and *unclosed ${'words '.repeat(40)}`,
      `\\*escaped ${'words '.repeat(40)} end*`,
      `snake_case_name ${'words '.repeat(40)} other_name`,
      `\`\`\`ts\n${'unclosed fence '.repeat(20)}`,
    ];
    for (const text of texts) {
      const parts = checked(text, 60);
      expect(parts.length).toBeGreaterThan(1);
      for (const part of parts) {
        expect(part.open).toBe('');
        expect(part.close).toBe('');
      }
    }
  });

  it('keeps chunks within 2,000 characters including the added markers', () => {
    const bold = `**${'a'.repeat(4500)}**`;
    const chunks = splitMessage(bold);
    expect(chunks.map((chunk) => chunk.length)).toEqual([2000, 2000, 512]);
    expect(chunks[0]).toBe(`**${'a'.repeat(1996)}**`);
    expect(chunks[1]).toBe(`**${'a'.repeat(1996)}**`);
    checked(bold, 2000);

    const fence = `\`\`\`javascript\n${'b'.repeat(5000)}\n\`\`\``;
    const parts = checked(fence, 2000);
    expect(parts[0]!.content.length).toBe(2000);
    expect(parts[1]!.content.length).toBe(2000);
    expect(parts[1]!.content.startsWith('```javascript\nbbb')).toBe(true);
    expect(parts[1]!.content.endsWith('b\n```')).toBe(true);
  });

  it('never splits surrogate pairs inside formatting', () => {
    const text = `||${'😀'.repeat(1500)}||`;
    const parts = checked(text, 2000);
    expect(parts[0]!.content.length).toBeLessThanOrEqual(2000);
    expect(parts[0]!.content.endsWith('😀||')).toBe(true);
    expect(parts[1]!.content.startsWith('||😀')).toBe(true);
  });

  it('keeps the invariants for random markdown', () => {
    const next = random(42);
    const alphabet = [
      'a',
      'b',
      ' ',
      '\n',
      '*',
      '**',
      '_',
      '__',
      '~~',
      '||',
      '`',
      '```',
      '```ts\n',
      '\n```\n',
      '\\',
      '😀',
    ];
    let compared = 0;
    for (let round = 0; round < 300; round++) {
      const length = Math.floor(next() * 400);
      let text = '';
      for (let i = 0; i < length; i++)
        text += alphabet[Math.floor(next() * alphabet.length)];
      const max = 20 + Math.floor(next() * 80);
      const parts = checked(text, max);
      // A plain fallback split (no valid boundary within max, e.g. a long run of backticks
      // and markers) cuts exactly at max and adds no markers, so code can change there;
      // compare the rest.
      const code = (marker: string) => marker.includes('`');
      const fallback = parts.some(
        (part, i) =>
          i + 1 < parts.length &&
          (code(part.close) !== code(parts[i + 1]!.open) ||
            (part.content === part.body && part.body.length === max)),
      );
      if (fallback) continue;
      expectSameCode(text, parts);
      compared++;
    }
    // 221 of 300 with this seed; the rest hit the fallback with a small max.
    expect(compared).toBeGreaterThan(200);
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
