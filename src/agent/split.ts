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

/** A paired markdown span: a fenced code block or an inline marker pair. */
interface Span {
  /** Opening marker [os, oe) and closing marker [cs, ce) in the text. */
  os: number;
  oe: number;
  cs: number;
  ce: number;
  /** Closes the span at a chunk end (`**`, `` ` ``, the fence run). */
  marker: string;
  /** Reopens it at the next chunk start (the marker, or the whole fence line). */
  reopen: string;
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

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})([^\n]*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const MARKER_CHARS = '*_~|`';
const PUNCT = /[!-/:-@[-`{-~]/;
const SPACE = /\s/;
const ALNUM = /[\p{L}\p{N}]/u;

/** Fenced code blocks (``` or ~~~) whose closing fence exists; unclosed fences are plain text. */
function findFences(text: string): Span[] {
  const lines: { start: number; end: number }[] = [];
  for (let start = 0; ;) {
    const newline = text.indexOf('\n', start);
    const end = newline < 0 ? text.length : newline;
    lines.push({ start, end });
    if (newline < 0) break;
    start = newline + 1;
  }
  const fences: Span[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const open = FENCE_OPEN.exec(text.slice(line.start, line.end));
    if (!open) continue;
    const run = open[2]!;
    if (run[0] === '`' && open[3]!.includes('`')) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const close = FENCE_CLOSE.exec(
        text.slice(lines[j]!.start, lines[j]!.end),
      );
      if (!close || close[1]![0] !== run[0] || close[1]!.length < run.length)
        continue;
      fences.push({
        os: line.start,
        oe: line.end + 1,
        cs: lines[j]!.start,
        ce: lines[j]!.end,
        marker: run,
        reopen: text.slice(line.start, line.end + 1),
        fence: true,
        parent: -1,
      });
      i = j;
      break;
    }
  }
  return fences;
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

/** Start of the next backtick run of exactly `n` in [from, end), or -1. */
function findBacktickRun(
  text: string,
  from: number,
  end: number,
  n: number,
): number {
  for (let i = from; i < end;) {
    if (text[i] !== '`') {
      i++;
      continue;
    }
    const length = runLength(text, i, end, '`');
    if (length === n) return i;
    i += length;
  }
  return -1;
}

/**
 * Inline markers in [start, end) (text outside fenced blocks). Code spans are atomic;
 * `\` escapes; a marker only counts when it pairs with a later closing marker, and
 * pairs that would cross another pair are dropped, so the result is properly nested.
 */
function findInline(
  text: string,
  start: number,
  end: number,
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
      const n = runLength(text, i, end, '`');
      const close = findBacktickRun(text, i + n, end, n);
      if (close < 0) i += n;
      else {
        pair(i, close, '`'.repeat(n));
        i = close + n;
      }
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
  const fences = findFences(text);
  const spans: Span[] = [...fences];
  let from = 0;
  for (const fence of fences) {
    findInline(text, from, fence.os, spans);
    from = fence.ce;
  }
  findInline(text, from, text.length, spans);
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
    for (let p = span.oe + 1; p < span.cs; p++) innermost[p] = index;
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
  // Inline markers hug the text: Discord ignores `** text` / `text **`.
  const lead =
    opening.length && !opening[0]!.fence
      ? body.length - body.trimStart().length
      : 0;
  const tail =
    closing.length && !closing[0]!.fence ? body.trimEnd().length : body.length;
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
 * inside a fenced code block closes the fence at the chunk end and reopens it (with its
 * language line) at the next start; inline markers (`**`, `*`, `_`, `__`, `~~`, `||`,
 * `` ` ``) open at the boundary are closed innermost first and reopened outermost first.
 * Only markers with a later closing partner count; code is never parsed for formatting.
 * Prefers ending after a newline in the chunk's last quarter (outside code when possible);
 * never splits a surrogate pair, a marker or a fence line. Text without markdown splits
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
