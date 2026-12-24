import { describe, expect, it } from 'vitest';
import { postName, renderPost, skippedLine } from './render.js';
import type { MirrorPost } from './render.js';

const base: MirrorPost = {
  seq: 1,
  at: '2026-11-22T10:00:00.000Z',
  author: { name: 'Implementor #2', type: 'agent' },
  kind: 'standard',
  auto: null,
  text: 'SHIPPED: parser fix',
  skipped: 0,
};

describe('A5 post rendering', () => {
  it('renders manual posts with the bold author name', () => {
    expect(renderPost(base)).toBe('**Implementor #2**\nSHIPPED: parser fix');
    expect(renderPost({ ...base, kind: 'alert' })).toBe(
      '**Implementor #2** · ⚠️ alert\nSHIPPED: parser fix',
    );
    expect(renderPost({ ...base, kind: 'silent' })).toBe(
      '**Implementor #2** · 🔕 silent\nSHIPPED: parser fix',
    );
  });

  it('calls user-authored posts "Minah user"', () => {
    expect(
      renderPost({ ...base, author: { name: 'Tradam', type: 'user' } }),
    ).toBe('**Minah user**\nSHIPPED: parser fix');
  });

  it('renders automatic posts without the name', () => {
    expect(renderPost({ ...base, auto: 'turn_done' })).toBe(
      '-# 🤖 SHIPPED: parser fix',
    );
    expect(renderPost({ ...base, auto: 'error', kind: 'alert' })).toBe(
      '⚠️ SHIPPED: parser fix',
    );
    expect(renderPost({ ...base, auto: 'closed', kind: 'silent' })).toBe(
      '-# 🤖 SHIPPED: parser fix',
    );
  });

  it('prepends the backlog notice with correct singular/plural', () => {
    expect(skippedLine(0)).toBe('');
    expect(skippedLine(1)).toBe(
      '-# ⚠️ 1 earlier board post was not mirrored (backlog).\n',
    );
    expect(skippedLine(4)).toBe(
      '-# ⚠️ 4 earlier board posts were not mirrored (backlog).\n',
    );
    expect(renderPost({ ...base, skipped: 2 })).toBe(
      '-# ⚠️ 2 earlier board posts were not mirrored (backlog).\n**Implementor #2**\nSHIPPED: parser fix',
    );
  });

  it('escapes the author name and cuts it to 80 characters', () => {
    expect(postName({ name: 'a_b*c`d', type: 'agent' })).toBe('a\\_b\\*c\\`d');
    const long = postName({ name: 'x'.repeat(200), type: 'agent' });
    expect(long).toHaveLength(80);
  });

  it('never escapes the post text', () => {
    const text = '**bold** [link](https://example.com) _under_';
    expect(renderPost({ ...base, text })).toBe(`**Implementor #2**\n${text}`);
  });
});

describe('IMG-A rendering', () => {
  it('appends escaped file notes and renders empty manual text as the header', () => {
    expect(
      renderPost({
        seq: 1,
        at: 'x',
        author: { name: 'Agent', type: 'agent' },
        kind: 'standard',
        auto: null,
        text: '',
        skipped: 0,
        fileNotes: ['re_port.pdf (2 MB)'],
      }),
    ).toBe('**Agent**\n-# 📎 re\\_port.pdf (2 MB) (not uploaded)');
    expect(
      renderPost({
        seq: 1,
        at: 'x',
        author: { name: 'Agent', type: 'agent' },
        kind: 'standard',
        auto: null,
        text: '',
        skipped: 0,
      }),
    ).toBe('**Agent**');
  });

  it('shows only files as only files and words over-limit files itself', () => {
    const files = [{ index: 0, name: 'a.mp4', mime: 'video/mp4', size: 3 }];
    expect(renderPost({ ...base, text: '', files })).toBe('');
    expect(renderPost({ ...base, kind: 'silent', text: '', files })).toBe('');
    const warning =
      "⚠ clip.mp4 (35 MB) is larger than Discord's upload limit (20 MB), so it isn't shown here.";
    expect(renderPost({ ...base, text: '', files, fileNotes: [warning] })).toBe(
      warning,
    );
    expect(renderPost({ ...base, text: '', fileNotes: [warning] })).toBe(
      `**Implementor #2**\n${warning}`,
    );
    expect(renderPost({ ...base, files, skipped: 1, text: '' })).toContain(
      '1 earlier board post was not mirrored',
    );
  });
});
