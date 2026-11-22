export const DISCORD_LIMIT = 2000;

/**
 * Lossless split: concatenating the chunks reproduces `text` exactly. Prefers ending a chunk
 * after a newline in its last quarter; never splits a surrogate pair. Whitespace-only chunks
 * (which Discord rejects) can only occur at the very end and are dropped.
 */
export function splitMessage(text: string, max = DISCORD_LIMIT): string[] {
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
