export const DISCORD_LIMIT = 2000;

/**
 * One chunk of {@link splitMarkdown}. `content` is what gets sent: `body` (a slice of the
 * original text) with `open` inserted at `openAt` and `close` inserted at `closeAt` (both
 * indices into `content`). Removing the two inserted strings gives back `body`, and the
 * bodies of all chunks concatenate to the original text.
 */
export interface SplitPart {
  content: string;
  body: string;
  open: string;
  openAt: number;
  close: string;
  closeAt: number;
}

/** A paired markdown span: a code block, an inline code span or an inline marker pair. */
interface Span {
  /** Opening marker [os, oe) and closing marker [cs, ce) in the text. */
  os: number;
  oe: number;
  cs: number;
  ce: number;
  /** Closes the span at a chunk end (`**`, `` ` ``, ```` ``` ````). */
  marker: string;
  /** Reopens it at the next chunk start (the marker, or ```` ``` ```` with its language line). */
  reopen: string;
  /** A ```` ``` ```` code block (Discord renders it as a block wherever it starts). */
  fence: boolean;
  parent: number;
}

interface Analysis {
  spans: Span[];
  /** Innermost span open at boundary p (os..oe < p < cs), or -1. */
  innermost: Int32Array;
  /** Boundaries that would split a marker, fence line, escape or surrogate pair. */
  blocked: Uint8Array;
}

/*
 * Discord's code rules (its client parser is simple-markdown with Discord rules; see
 * https://gist.github.com/nurdism/a6baac5dcaadff024b58f0c7f6101239, "a faithful
 * recreation of discord flavored markdown as of 2024"). Both are tried, code block
 * first, at every backtick that is not escaped or already inside code, whether or not it
 * starts a line: a ``` pairs with the next ``` anywhere (lazy), and the language is only
 * taken when ``` is directly followed by a word and a newline. Discord has no ~~~ fence
 * rule, so ~~~ is plain text. Escape is simple-markdown's `\` + non-alphanumeric.
 */
const CODE_BLOCK = /```(?:([a-z0-9_+\-.#]+?)\n)?\n*([^\n][^]*?)\n*```/iy;
const INLINE_CODE = /(`+)([\s\S]*?[^`])\1(?!`)/y;
const ESCAPABLE = /[^0-9A-Za-z\s]/;
const MARKER_CHARS = '*_~|`';
const PUNCT = /[!-/:-@[-`{-~]/;
const SPACE = /\s/;
const ALNUM = /[\p{L}\p{N}]/u;

/**
 * Code as Discord pairs it, scanning left to right: ``` code blocks (fence) and inline
 * `code` spans. A backtick that pairs with nothing is plain text (no markers are added).
 */
function findCode(text: string): Span[] {
  const spans: Span[] = [];
  for (let i = 0; i < text.length;) {
    const char = text[i]!;
    if (char === '\\') {
      i += i + 1 < text.length && ESCAPABLE.test(text[i + 1]!) ? 2 : 1;
      continue;
    }
    if (char !== '`') {
      i++;
      continue;
    }
    CODE_BLOCK.lastIndex = i;
    const block = CODE_BLOCK.exec(text);
    if (block) {
      const lang = block[1];
      let oe = i + 3 + (lang === undefined ? 0 : lang.length + 1);
      while (text[oe] === '\n') oe++;
      const ce = i + block[0].length;
      spans.push({
        os: i,
        oe,
        cs: oe + block[2]!.length,
        ce,
        marker: '```',
        // `\n` keeps the next chunk's first word from becoming a language tag.
        reopen: lang === undefined ? '```\n' : `\`\`\`${lang}\n`,
        fence: true,
        parent: -1,
      });
      i = ce;
      continue;
    }
    INLINE_CODE.lastIndex = i;
    const inline = INLINE_CODE.exec(text);
    if (inline) {
      const run = inline[1]!;
      spans.push({
        os: i,
        oe: i + run.length,
        cs: i + run.length + inline[2]!.length,
        ce: i + inline[0].length,
        marker: run,
        reopen: run,
        fence: false,
        parent: -1,
      });
      i += inline[0].length;
      continue;
    }
    i++;
  }
  return spans;
}

function runLength(
  text: string,
  at: number,
  end: number,
  char: string,
): number {
  let n = 0;
  while (at + n < end && text[at + n] === char) n++;
  return n;
}

/**
 * Inline markers in [start, end) (text outside code blocks). Inline code spans (from
 * {@link findCode}, keyed by start) are atomic; other backticks are plain text. `\`
 * escapes; a marker only counts when it pairs with a later closing marker, and pairs
 * that would cross another pair are dropped, so the result is properly nested.
 */
function findInline(
  text: string,
  start: number,
  end: number,
  code: Map<number, Span>,
  spans: Span[],
): void {
  const stack: { char: string; length: number; os: number }[] = [];
  const pair = (os: number, cs: number, marker: string) =>
    spans.push({
      os,
      oe: os + marker.length,
      cs,
      ce: cs + marker.length,
      marker,
      reopen: marker,
      fence: false,
      parent: -1,
    });
  let i = start;
  while (i < end) {
    const char = text[i]!;
    if (char === '\\') {
      i += i + 1 < end && PUNCT.test(text[i + 1]!) ? 2 : 1;
      continue;
    }
    if (char === '`') {
      const span = code.get(i);
      if (span && span.ce <= end) {
        spans.push(span);
        i = span.ce;
      } else i++;
      continue;
    }
    if (!'*_~|'.includes(char)) {
      i++;
      continue;
    }
    const n = runLength(text, i, end, char);
    const unit = char === '~' || char === '|' ? 2 : 0;
    if (unit && n % 2) {
      i += n;
      continue;
    }
    const prev = i > start ? text[i - 1]! : ' ';
    const next = i + n < end ? text[i + n]! : ' ';
    let canOpen = !SPACE.test(next);
    let canClose = !SPACE.test(prev);
    if (char === '_') {
      if (ALNUM.test(prev)) canOpen = false;
      if (ALNUM.test(next)) canClose = false;
    }
    let at = i;
    let left = n;
    if (canClose)
      while (left > 0) {
        let k = stack.length - 1;
        while (k >= 0 && stack[k]!.char !== char) k--;
        if (k < 0 || stack[k]!.length > left) break;
        const entry = stack[k]!;
        stack.length = k;
        pair(entry.os, at, char.repeat(entry.length));
        at += entry.length;
        left -= entry.length;
      }
    if (canOpen)
      while (left > 0) {
        const length = unit || Math.min(2, left);
        stack.push({ char, length, os: at });
        at += length;
        left -= length;
      }
    i += n;
  }
}

function analyse(text: string): Analysis {
  const code = findCode(text);
  const fences = code.filter((span) => span.fence);
  const inlineCode = new Map(
    code.filter((span) => !span.fence).map((span) => [span.os, span]),
  );
  const spans: Span[] = [...fences];
  let from = 0;
  for (const fence of fences) {
    findInline(text, from, fence.os, inlineCode, spans);
    from = fence.ce;
  }
  findInline(text, from, text.length, inlineCode, spans);
  spans.sort((a, b) => a.os - b.os || b.ce - a.ce);

  const n = text.length;
  const innermost = new Int32Array(n + 1).fill(-1);
  const blocked = new Uint8Array(n + 1);
  const open: number[] = [];
  spans.forEach((span, index) => {
    while (open.length && spans[open[open.length - 1]!]!.ce <= span.os)
      open.pop();
    span.parent = open.length ? open[open.length - 1]! : -1;
    open.push(index);
    for (let p = span.oe + 1; p < span.cs; p++) {
      innermost[p] = index;
      // An added marker next to a backtick would change the run Discord pairs.
      if (span.marker[0] === '`' && (text[p - 1] === '`' || text[p] === '`'))
        blocked[p] = 1;
    }
    for (let p = span.os + 1; p <= span.oe; p++) blocked[p] = 1;
    for (let p = span.cs; p < span.ce; p++) blocked[p] = 1;
  });
  for (let p = 1; p < n; p++) {
    const before = text.charCodeAt(p - 1);
    const after = text.charCodeAt(p);
    if (
      (before >= 0xd800 &&
        before <= 0xdbff &&
        after >= 0xdc00 &&
        after <= 0xdfff) ||
      text[p - 1] === '\\' ||
      (text[p - 1] === text[p] && MARKER_CHARS.includes(text[p]!))
    )
      blocked[p] = 1;
  }
  return { spans, innermost, blocked };
}

/** Spans open at boundary p, outermost first. */
function openAt(analysis: Analysis, p: number): Span[] {
  const result: Span[] = [];
  for (
    let index = analysis.innermost[p]!;
    index >= 0;
    index = analysis.spans[index]!.parent
  )
    result.unshift(analysis.spans[index]!);
  return result;
}

function closeLength(text: string, analysis: Analysis, p: number): number {
  let length = 0;
  let fence = false;
  for (
    let index = analysis.innermost[p]!;
    index >= 0;
    index = analysis.spans[index]!.parent
  ) {
    length += analysis.spans[index]!.marker.length;
    fence ||= analysis.spans[index]!.fence;
  }
  return length + (fence && text[p - 1] !== '\n' ? 1 : 0);
}

function inFence(analysis: Analysis, p: number): boolean {
  const index = analysis.innermost[p]!;
  return index >= 0 && analysis.spans[index]!.fence;
}

/** Chunk [start, end): reopen what is open at start, close what is open at end. */
function buildPart(
  text: string,
  start: number,
  end: number,
  opening: Span[],
  closing: Span[],
): SplitPart {
  const body = text.slice(start, end);
  const inlineOnly =
    !opening.some((s) => s.fence) && !closing.some((s) => s.fence);
  if (inlineOnly && body.trim() === '')
    return {
      content: body,
      body,
      open: '',
      openAt: 0,
      close: '',
      closeAt: body.length,
    };
  const open = opening.map((span) => span.reopen).join('');
  let close = closing
    .map((span) => span.marker)
    .reverse()
    .join('');
  if (closing[0]?.fence && !body.endsWith('\n')) close = `\n${close}`;
  // Inline markers hug the text: Discord ignores `** text` / `text **`. Code (always the
  // innermost span) keeps its whitespace, and a backtick marker must not touch a backtick.
  const code = (spans: Span[]) => spans.at(-1)?.marker[0] === '`';
  const lead =
    opening.length && !code(opening)
      ? body.length - body.trimStart().length
      : 0;
  const tail =
    closing.length && !code(closing) ? body.trimEnd().length : body.length;
  const content =
    body.slice(0, lead) +
    open +
    body.slice(lead, tail) +
    close +
    body.slice(tail);
  return {
    content,
    body,
    open,
    openAt: lead,
    close,
    closeAt: tail + open.length,
  };
}

/**
 * Markdown-aware split. Each chunk is ≤ `max` including inserted markers. A chunk boundary
 * inside a ``` code block (paired as Discord pairs it, also mid-line; see
 * {@link findCode}) closes it at the chunk end and reopens it (with its language line) at
 * the next start; inline markers (`**`, `*`, `_`, `__`, `~~`, `||`, `` ` ``) open at the
 * boundary are closed innermost first and reopened outermost first. Only markers with a
 * later closing partner count; code is never parsed for formatting. Prefers ending after
 * a newline in the chunk's last quarter (outside code when possible); never splits a
 * surrogate pair, a marker, a code opener or a backtick run. Text without markdown splits
 * exactly as a plain lossless split.
 */
export function splitMarkdown(text: string, max = DISCORD_LIMIT): SplitPart[] {
  const parts: SplitPart[] = [];
  const analysis = analyse(text);
  const quarter = Math.floor(max * 0.75);
  const half = Math.floor(max / 2);
  let pos = 0;
  while (pos < text.length) {
    const opening = openAt(analysis, pos);
    const openLength = opening.reduce(
      (sum, span) => sum + span.reopen.length,
      0,
    );
    if (openLength + text.length - pos <= max) {
      parts.push(buildPart(text, pos, text.length, opening, []));
      break;
    }
    let hard = -1;
    let newlineOut = -1;
    let newlineOutHalf = -1;
    let newlineIn = -1;
    for (let p = Math.min(text.length, pos + max - openLength); p > pos; p--) {
      if (openLength + p - pos <= half && hard >= 0) break;
      if (analysis.blocked[p]) continue;
      const length = openLength + p - pos + closeLength(text, analysis, p);
      if (length > max) continue;
      if (hard < 0) hard = p;
      if (text[p - 1] !== '\n') continue;
      if (inFence(analysis, p)) {
        if (newlineIn < 0 && length > quarter) newlineIn = p;
      } else {
        if (newlineOut < 0 && length > quarter) newlineOut = p;
        if (newlineOutHalf < 0 && length > half) newlineOutHalf = p;
      }
    }
    let end: number;
    if (newlineOut >= 0) end = newlineOut;
    else if (hard >= 0 && inFence(analysis, hard) && newlineOutHalf >= 0)
      end = newlineOutHalf;
    else if (newlineIn >= 0) end = newlineIn;
    else end = hard;
    if (end < 0) {
      // Pathological (e.g. a fence line longer than max): plain split, no markers.
      end = Math.min(text.length, pos + max);
      const code = text.charCodeAt(end - 1);
      if (end < text.length && code >= 0xd800 && code <= 0xdbff) end--;
      if (end <= pos) end = pos + 1;
      const body = text.slice(pos, end);
      parts.push({
        content: body,
        body,
        open: '',
        openAt: 0,
        close: '',
        closeAt: body.length,
      });
    } else
      parts.push(buildPart(text, pos, end, opening, openAt(analysis, end)));
    pos = end;
  }
  if (!parts.length)
    parts.push({
      content: text,
      body: text,
      open: '',
      openAt: 0,
      close: '',
      closeAt: 0,
    });
  return parts;
}

/**
 * Split for Discord: {@link splitMarkdown} chunks, dropping whitespace-only chunks (which
 * Discord rejects) unless that would leave none.
 */
export function splitMessage(text: string, max = DISCORD_LIMIT): string[] {
  const chunks = splitMarkdown(text, max).map((part) => part.content);
  const kept = chunks.filter((chunk) => chunk.trim() !== '');
  return kept.length ? kept : chunks.slice(0, 1);
}

/** Keep the start and end, replacing the middle with an omission marker. */
export function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = (omitted: number) =>
    `…[${omitted.toLocaleString('en-US')} characters omitted]…`;
  let keep = max - marker(text.length).length;
  if (keep < 2) return text.slice(0, max);
  keep = max - marker(text.length - keep).length;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return `${text.slice(0, head)}${marker(text.length - keep)}${tail ? text.slice(-tail) : ''}`;
}
