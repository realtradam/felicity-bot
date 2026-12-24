import { escapeMarkdown } from 'discord.js';

export type PostKind = 'standard' | 'alert' | 'silent';
export type AutoKind =
  'spawned' | 'turn_done' | 'flag_raised' | 'flag_cleared' | 'error' | 'closed';

export interface MirrorPost {
  seq: number;
  at: string;
  author: { name: string; type: 'agent' | 'user' };
  kind: PostKind;
  auto: AutoKind | null;
  text: string;
  skipped: number;
  /** IMG-A: staged images and videos to upload with the post. */
  files?:
    { index: number; name: string; mime: string; size: number }[] | undefined;
  /** IMG-A: attachments that cannot be uploaded (listed as text lines). */
  fileNotes?: string[] | undefined;
}

/** A1's post author name as it appears in Discord: escaped, then cut to 80 characters. */
export function postName(author: MirrorPost['author']): string {
  if (author.type === 'user') return 'Minah user';
  return escapeMarkdown(author.name).slice(0, 80);
}

export function skippedLine(skipped: number): string {
  if (skipped <= 0) return '';
  const plural = skipped === 1 ? 'post was' : 'posts were';
  return `-# ⚠️ ${skipped} earlier board ${plural} not mirrored (backlog).\n`;
}

/** `35 MB` / `20.1 MB`: MiB as Discord counts them, rounded up so it never hides an excess. */
export function fileSize(bytes: number): string {
  const tenths = Math.ceil((bytes * 10) / (1024 * 1024));
  return `${tenths / 10} MB`;
}

/** The line that stands in for a file Discord would not take. */
export function fileWarning(
  file: { name: string; size: number },
  failed: boolean,
): string {
  const what = `⚠ ${escapeMarkdown(file.name)} (${fileSize(file.size)})`;
  return failed
    ? `${what} couldn't be uploaded to Discord, so it isn't shown here.`
    : `${what} is larger than Discord accepts, so it isn't shown here.`;
}

function noteLine(note: string): string {
  const line = escapeMarkdown(note.replace(/[\r\n]+/g, ' '));
  // Minah words a file over the upload limit as a complete warning.
  return line.startsWith('⚠ ') ? line : `-# 📎 ${line} (not uploaded)`;
}

/**
 * A5: render one Minah board post for Discord. Text is never escaped (agents write
 * Markdown); the backlog notice is prepended when Minah dropped posts. A manual post that
 * is only files is shown as only files: without author line, '' when there are no notes.
 */
export function renderPost(post: MirrorPost): string {
  const name = postName(post.author);
  let body: string;
  if (post.auto === null) {
    const marks =
      (post.kind === 'alert' ? ' · ⚠️ alert' : '') +
      (post.kind === 'silent' ? ' · 🔕 silent' : '');
    if (post.text) body = `**${name}**${marks}\n${post.text}`;
    // Files that are all missing still need a sender for their notes.
    else body = post.files?.length ? '' : `**${name}**${marks}`;
  } else if (post.kind === 'alert') body = `⚠️ ${post.text}`;
  else body = `-# 🤖 ${post.text}`;
  const notes = (post.fileNotes ?? []).map(noteLine);
  return (
    skippedLine(post.skipped) +
    [post.text ? body : body.trimEnd(), ...notes].filter(Boolean).join('\n')
  );
}
