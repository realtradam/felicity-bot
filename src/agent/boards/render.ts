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
  /** IMG-A: staged images to upload with the post. */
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

/**
 * A5: render one Minah board post for Discord. Text is never escaped (agents write
 * Markdown); the backlog notice is prepended when Minah dropped posts.
 */
export function renderPost(post: MirrorPost): string {
  const name = postName(post.author);
  let body: string;
  if (post.auto === null) {
    const marks =
      (post.kind === 'alert' ? ' · ⚠️ alert' : '') +
      (post.kind === 'silent' ? ' · 🔕 silent' : '');
    // A manual post with empty text (files only) is the header line alone.
    body = `**${name}**${marks}` + (post.text ? `\n${post.text}` : '');
  } else if (post.kind === 'alert') body = `⚠️ ${post.text}`;
  else body = `-# 🤖 ${post.text}`;
  const notes = (post.fileNotes ?? []).map(
    (note) =>
      `\n-# 📎 ${escapeMarkdown(note.replace(/[\r\n]+/g, ' '))} (not uploaded)`,
  );
  return `${skippedLine(post.skipped)}${post.text ? body : body.trimEnd()}${notes.join('')}`;
}
