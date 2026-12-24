import type Database from 'better-sqlite3';

export type BoardStatus = 'pending' | 'active' | 'detached' | 'rejected';
export type LiveStatus = 'pending' | 'active';
export type AutoMode = 'notify' | 'all' | 'none';
export type BoardCloseReason =
  | 'command'
  | 'minah'
  | 'board_deleted'
  | 'team_deleted'
  | 'channel_deleted'
  | 'thread_deleted'
  | 'guild_removed'
  | 'client_gone'
  | 'rejected'
  | 'timeout';
export type BoardEventKind =
  'link.attach' | 'link.updated' | 'link.detached' | 'board.message';

export interface BoardAuthor {
  id: string;
  username: string;
  displayName: string;
  isOwner: boolean;
}

export interface BoardClientRecord {
  clientId: string;
  name: string;
  directoryAt: number | null;
  lastPollAt: number | null;
  polling: boolean;
  ackedCursor: number;
  createdAt: number;
}

export interface BoardDirectoryEntry {
  teamId: string;
  teamName: string;
  boardId: string;
  boardName: string;
}

export interface BoardDirectoryRow extends BoardDirectoryEntry {
  clientId: string;
  clientName: string;
  directoryAt: number;
}

export interface BoardLinkRecord {
  linkId: string;
  clientId: string;
  teamId: string;
  boardId: string;
  teamName: string;
  boardName: string;
  guildId: string;
  channelId: string;
  guildName: string;
  channelName: string;
  status: BoardStatus;
  autoMode: AutoMode;
  attachedBy: BoardAuthor;
  sourceMessageId: string;
  pendingReplyId: string | null;
  count: number;
  lastSeq: number;
  closeReason: BoardCloseReason | null;
  createdAt: number;
  activatedAt: number | null;
  closedAt: number | null;
}

export interface BoardEventResult {
  status: 'posted' | 'rejected';
  seq?: number;
  reason?: string;
  detail?: string;
}

export interface BoardEventRecord {
  cursor: number;
  clientId: string;
  linkId: string;
  kind: BoardEventKind;
  guildId: string;
  channelId: string;
  sourceMessageId: string | null;
  data: Record<string, unknown>;
  clock: boolean;
  result: BoardEventResult | null;
  createdAt: number;
}

interface ClientRow {
  clientId: string;
  name: string;
  directoryAt: number | null;
  lastPollAt: number | null;
  polling: number;
  ackedCursor: number;
  createdAt: number;
}

interface LinkRow {
  linkId: string;
  clientId: string;
  teamId: string;
  boardId: string;
  teamName: string;
  boardName: string;
  guildId: string;
  channelId: string;
  guildName: string;
  channelName: string;
  status: BoardStatus;
  autoMode: AutoMode;
  attachedBy: string;
  sourceMessageId: string;
  pendingReplyId: string | null;
  count: number;
  lastSeq: number;
  closeReason: BoardCloseReason | null;
  createdAt: number;
  activatedAt: number | null;
  closedAt: number | null;
}

interface EventRow {
  cursor: number;
  clientId: string;
  linkId: string;
  kind: BoardEventKind;
  guildId: string;
  channelId: string;
  sourceMessageId: string | null;
  data: string;
  clock: number;
  result: string | null;
  createdAt: number;
}

const CLIENT_COLUMNS = `
  client_id AS clientId, name, directory_at AS directoryAt, last_poll_at AS lastPollAt,
  polling, acked_cursor AS ackedCursor, created_at AS createdAt`;

const LINK_COLUMNS = `
  link_id AS linkId, client_id AS clientId, team_id AS teamId, board_id AS boardId,
  team_name AS teamName, board_name AS boardName, guild_id AS guildId, channel_id AS channelId,
  guild_name AS guildName, channel_name AS channelName, status, auto_mode AS autoMode, attached_by AS attachedBy, source_message_id AS sourceMessageId,
  pending_reply_id AS pendingReplyId, count, last_seq AS lastSeq, close_reason AS closeReason,
  created_at AS createdAt, activated_at AS activatedAt, closed_at AS closedAt`;

const EVENT_COLUMNS = `
  cursor, client_id AS clientId, link_id AS linkId, kind, guild_id AS guildId,
  channel_id AS channelId, source_message_id AS sourceMessageId, data, clock, result,
  created_at AS createdAt`;

function toClient(row: ClientRow): BoardClientRecord {
  return {
    clientId: row.clientId,
    name: row.name,
    directoryAt: row.directoryAt,
    lastPollAt: row.lastPollAt,
    polling: Boolean(row.polling),
    ackedCursor: row.ackedCursor,
    createdAt: row.createdAt,
  };
}

function toLink(row: LinkRow): BoardLinkRecord {
  return {
    linkId: row.linkId,
    clientId: row.clientId,
    teamId: row.teamId,
    boardId: row.boardId,
    teamName: row.teamName,
    boardName: row.boardName,
    guildId: row.guildId,
    channelId: row.channelId,
    guildName: row.guildName,
    channelName: row.channelName,
    status: row.status,
    autoMode: row.autoMode,
    attachedBy: JSON.parse(row.attachedBy) as BoardAuthor,
    sourceMessageId: row.sourceMessageId,
    pendingReplyId: row.pendingReplyId,
    count: row.count,
    lastSeq: row.lastSeq,
    closeReason: row.closeReason,
    createdAt: row.createdAt,
    activatedAt: row.activatedAt,
    closedAt: row.closedAt,
  };
}

function toEvent(row: EventRow): BoardEventRecord {
  return {
    cursor: row.cursor,
    clientId: row.clientId,
    linkId: row.linkId,
    kind: row.kind,
    guildId: row.guildId,
    channelId: row.channelId,
    sourceMessageId: row.sourceMessageId,
    data: JSON.parse(row.data) as Record<string, unknown>,
    clock: Boolean(row.clock),
    result: row.result ? (JSON.parse(row.result) as BoardEventResult) : null,
    createdAt: row.createdAt,
  };
}

export interface BoardFileRecord {
  /** Relative to the board-files directory: `in/<uuid>/<id>` or `out/<link>/<seq>/<index>`. */
  path: string;
  direction: 'in' | 'out';
  eventCursor: number | null;
  linkId: string | null;
  seq: number | null;
  /** Attachment id (in) or staging index (out). */
  fileKey: string;
  name: string;
  mime: string;
  size: number;
  createdAt: number;
}

const FILE_COLUMNS = `
  path, direction, event_cursor AS eventCursor, link_id AS linkId, seq, file_key AS fileKey,
  name, mime, size, created_at AS createdAt`;

export const BOARD_EXPIRED_RESULT: BoardEventResult = {
  status: 'rejected',
  reason: 'expired',
};

/**
 * Minah message-board tables in `agent.sqlite` (schema 2): clients and their board
 * directories, links to Discord channels, the per-client event feed, mirrored posts and
 * reply notices. One owned handle, shared with `AgentStore`.
 */
export class BoardStore {
  constructor(private readonly db: Database.Database) {}

  // ---- clients -------------------------------------------------------------

  client(clientId: string): BoardClientRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT ${CLIENT_COLUMNS} FROM board_clients WHERE client_id = ?`,
      )
      .get(clientId) as ClientRow | undefined;
    return row ? toClient(row) : undefined;
  }

  clients(): BoardClientRecord[] {
    return (
      this.db
        .prepare(`SELECT ${CLIENT_COLUMNS} FROM board_clients ORDER BY name`)
        .all() as ClientRow[]
    ).map(toClient);
  }

  /** Create an unknown client (first poll or first directory publish). */
  ensureClient(clientId: string, name: string, now: number): BoardClientRecord {
    this.db
      .prepare(
        `INSERT INTO board_clients (client_id, name, created_at) VALUES (?, ?, ?)
         ON CONFLICT(client_id) DO NOTHING`,
      )
      .run(clientId, name, now);
    return this.client(clientId)!;
  }

  /**
   * Replace a client's directory in one transaction and refresh the names of that client's
   * live links whose board is still listed. Links whose board disappeared are left alone
   * (Minah detaches them explicitly).
   */
  putDirectory(
    clientId: string,
    name: string,
    entries: BoardDirectoryEntry[],
    now: number,
  ): BoardClientRecord {
    this.db
      .transaction(() => {
        this.db
          .prepare(
            `INSERT INTO board_clients (client_id, name, created_at) VALUES (?, ?, ?)
             ON CONFLICT(client_id) DO UPDATE SET name = excluded.name`,
          )
          .run(clientId, name, now);
        this.db
          .prepare('DELETE FROM board_directory WHERE client_id = ?')
          .run(clientId);
        const insert = this.db.prepare(
          `INSERT OR REPLACE INTO board_directory
             (client_id, team_id, board_id, team_name, board_name)
           VALUES (?, ?, ?, ?, ?)`,
        );
        for (const entry of entries)
          insert.run(
            clientId,
            entry.teamId,
            entry.boardId,
            entry.teamName,
            entry.boardName,
          );
        this.db
          .prepare(
            'UPDATE board_clients SET directory_at = ? WHERE client_id = ?',
          )
          .run(now, clientId);
        const rename = this.db.prepare(
          `UPDATE board_links SET team_name = ?, board_name = ?
           WHERE client_id = ? AND team_id = ? AND board_id = ?
             AND status IN ('pending','active')
             AND (team_name IS NOT ? OR board_name IS NOT ?)`,
        );
        for (const entry of entries)
          rename.run(
            entry.teamName,
            entry.boardName,
            clientId,
            entry.teamId,
            entry.boardId,
            entry.teamName,
            entry.boardName,
          );
      })
      .immediate();
    return this.client(clientId)!;
  }

  directorySize(clientId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM board_directory WHERE client_id = ?')
      .get(clientId) as { n: number };
    return row.n;
  }

  /** Directory search for attach resolution, limited to fresh directories (A2.5). */
  searchDirectory(
    match: { boardId: string; teamId?: string; clientId?: string },
    since: number,
  ): BoardDirectoryRow[] {
    const where = ['d.board_id = ?', 'c.directory_at >= ?'];
    const args: unknown[] = [match.boardId, since];
    if (match.teamId) {
      where.push('d.team_id = ?');
      args.push(match.teamId);
    }
    if (match.clientId) {
      where.push('d.client_id = ?');
      args.push(match.clientId);
    }
    return (
      this.db
        .prepare(
          `SELECT d.client_id AS clientId, c.name AS clientName, d.team_id AS teamId,
                  d.board_id AS boardId, d.team_name AS teamName, d.board_name AS boardName,
                  c.directory_at AS directoryAt
           FROM board_directory d JOIN board_clients c ON c.client_id = d.client_id
           WHERE ${where.join(' AND ')}
           ORDER BY c.name, d.team_name, d.board_name LIMIT 11`,
        )
        .all(...args) as BoardDirectoryRow[]
    ).map((row) => ({ ...row, directoryAt: row.directoryAt }));
  }

  // ---- links ---------------------------------------------------------------

  createLink(link: BoardLinkRecord): BoardLinkRecord {
    this.db
      .prepare(
        `INSERT INTO board_links (link_id, client_id, team_id, board_id, team_name, board_name,
           guild_id, channel_id, guild_name, channel_name, status, auto_mode, attached_by,
           source_message_id, pending_reply_id, count, last_seq, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        link.linkId,
        link.clientId,
        link.teamId,
        link.boardId,
        link.teamName,
        link.boardName,
        link.guildId,
        link.channelId,
        link.guildName,
        link.channelName,
        link.status,
        link.autoMode,
        JSON.stringify(link.attachedBy),
        link.sourceMessageId,
        link.pendingReplyId,
        link.count,
        link.lastSeq,
        link.createdAt,
      );
    return this.link(link.linkId)!;
  }

  link(linkId: string): BoardLinkRecord | undefined {
    const row = this.db
      .prepare(`SELECT ${LINK_COLUMNS} FROM board_links WHERE link_id = ?`)
      .get(linkId) as LinkRow | undefined;
    return row ? toLink(row) : undefined;
  }

  liveLinkForChannel(channelId: string): BoardLinkRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT ${LINK_COLUMNS} FROM board_links
         WHERE channel_id = ? AND status IN ('pending','active')`,
      )
      .get(channelId) as LinkRow | undefined;
    return row ? toLink(row) : undefined;
  }

  liveLinkForBoard(
    clientId: string,
    teamId: string,
    boardId: string,
  ): BoardLinkRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT ${LINK_COLUMNS} FROM board_links
         WHERE client_id = ? AND team_id = ? AND board_id = ? AND status IN ('pending','active')`,
      )
      .get(clientId, teamId, boardId) as LinkRow | undefined;
    return row ? toLink(row) : undefined;
  }

  /** Newest first; closed links are capped at the newest 200. */
  links(filter: {
    clientId?: string;
    statuses: BoardStatus[];
  }): BoardLinkRecord[] {
    const statuses = filter.statuses.length
      ? filter.statuses
      : ['pending', 'active'];
    const where = [`status IN (${statuses.map(() => '?').join(',')})`];
    const args: unknown[] = [...statuses];
    if (filter.clientId) {
      where.push('client_id = ?');
      args.push(filter.clientId);
    }
    return (
      this.db
        .prepare(
          `SELECT ${LINK_COLUMNS} FROM board_links WHERE ${where.join(' AND ')}
           ORDER BY created_at DESC LIMIT 200`,
        )
        .all(...args) as LinkRow[]
    ).map(toLink);
  }

  linksWhere(
    column: 'channel_id' | 'guild_id' | 'client_id',
    value: string,
  ): BoardLinkRecord[] {
    return (
      this.db
        .prepare(
          `SELECT ${LINK_COLUMNS} FROM board_links
           WHERE ${column} = ? AND status IN ('pending','active')`,
        )
        .all(value) as LinkRow[]
    ).map(toLink);
  }

  setLinkNames(linkId: string, teamName: string, boardName: string): void {
    this.db
      .prepare(
        'UPDATE board_links SET team_name = ?, board_name = ? WHERE link_id = ?',
      )
      .run(teamName, boardName, linkId);
  }

  /** Keep the stored Discord names in step with a live cache (Q1). */
  setLinkChannelNames(
    linkId: string,
    guildName: string,
    channelName: string,
  ): void {
    this.db
      .prepare(
        'UPDATE board_links SET guild_name = ?, channel_name = ? WHERE link_id = ?',
      )
      .run(guildName, channelName, linkId);
  }

  activateLink(linkId: string, now: number): void {
    this.db
      .prepare(
        `UPDATE board_links SET status = 'active', activated_at = ?
         WHERE link_id = ? AND status = 'pending'`,
      )
      .run(now, linkId);
  }

  /**
   * Close a live link. Returns false when it was already closed, so callers can stay
   * idempotent without a second query.
   */
  closeLink(
    linkId: string,
    status: Extract<BoardStatus, 'detached' | 'rejected'>,
    reason: BoardCloseReason,
    now: number,
  ): boolean {
    return (
      this.db
        .prepare(
          `UPDATE board_links SET status = ?, close_reason = ?, closed_at = ?
           WHERE link_id = ? AND status IN ('pending','active')`,
        )
        .run(status, reason, now, linkId).changes > 0
    );
  }

  setAutoMode(linkId: string, autoMode: AutoMode): void {
    this.db
      .prepare('UPDATE board_links SET auto_mode = ? WHERE link_id = ?')
      .run(autoMode, linkId);
  }

  setLastSeq(linkId: string, seq: number): void {
    this.db
      .prepare('UPDATE board_links SET last_seq = ? WHERE link_id = ?')
      .run(seq, linkId);
  }

  setPendingReply(linkId: string, messageId: string): void {
    this.db
      .prepare('UPDATE board_links SET pending_reply_id = ? WHERE link_id = ?')
      .run(messageId, linkId);
  }

  // ---- clients presence ----------------------------------------------------

  setPolling(clientId: string, polling: boolean, now: number): void {
    this.db
      .prepare(
        `UPDATE board_clients SET polling = ?, last_poll_at = ? WHERE client_id = ?`,
      )
      .run(polling ? 1 : 0, now, clientId);
  }

  resetPolling(): void {
    this.db.prepare('UPDATE board_clients SET polling = 0').run();
  }

  // ---- events --------------------------------------------------------------

  appendEvent(event: {
    clientId: string;
    linkId: string;
    kind: BoardEventKind;
    guildId: string;
    channelId: string;
    sourceMessageId: string | null;
    data: Record<string, unknown>;
    clock?: boolean;
    createdAt: number;
  }): BoardEventRecord {
    const result = this.db
      .prepare(
        `INSERT INTO board_events (client_id, link_id, kind, guild_id, channel_id,
           source_message_id, data, clock, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.clientId,
        event.linkId,
        event.kind,
        event.guildId,
        event.channelId,
        event.sourceMessageId,
        JSON.stringify(event.data),
        event.clock ? 1 : 0,
        event.createdAt,
      );
    return this.event(Number(result.lastInsertRowid))!;
  }

  /**
   * IMG-A: insert a `board.message` whose data needs its own cursor (attachment
   * `fetchPath`s) and claim the inbound files downloaded for it, in one transaction.
   */
  appendEventWithFiles(
    event: Parameters<BoardStore['appendEvent']>[0],
    build: (cursor: number) => Record<string, unknown>,
    filePaths: string[],
  ): BoardEventRecord {
    return this.db
      .transaction(() => {
        const inserted = this.appendEvent(event);
        this.db
          .prepare('UPDATE board_events SET data = ? WHERE cursor = ?')
          .run(JSON.stringify(build(inserted.cursor)), inserted.cursor);
        const claim = this.db.prepare(
          'UPDATE board_files SET event_cursor = ? WHERE path = ?',
        );
        for (const path of filePaths) claim.run(inserted.cursor, path);
        return this.event(inserted.cursor)!;
      })
      .immediate();
  }

  /** The `board.message` event created from a Discord message (harness, tests). */
  eventForSource(messageId: string): BoardEventRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT ${EVENT_COLUMNS} FROM board_events
         WHERE source_message_id = ? AND kind = 'board.message' ORDER BY cursor DESC`,
      )
      .get(messageId) as EventRow | undefined;
    return row ? toEvent(row) : undefined;
  }

  // ---- files (IMG-A) -------------------------------------------------------

  /** The 2 GiB cap is over this sum (inbound and staged files). */
  fileBytes(): number {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(size), 0) AS n FROM board_files')
      .get() as { n: number };
    return row.n;
  }

  /** Insert or replace (re-staging the same index replaces the earlier upload). */
  putFile(file: BoardFileRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO board_files
           (path, direction, event_cursor, link_id, seq, file_key, name, mime, size, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        file.path,
        file.direction,
        file.eventCursor,
        file.linkId,
        file.seq,
        file.fileKey,
        file.name,
        file.mime,
        file.size,
        file.createdAt,
      );
  }

  file(path: string): BoardFileRecord | undefined {
    return this.db
      .prepare(`SELECT ${FILE_COLUMNS} FROM board_files WHERE path = ?`)
      .get(path) as BoardFileRecord | undefined;
  }

  inboundFile(
    cursor: number,
    attachmentId: string,
  ): BoardFileRecord | undefined {
    return this.db
      .prepare(
        `SELECT ${FILE_COLUMNS} FROM board_files
         WHERE direction = 'in' AND event_cursor = ? AND file_key = ?`,
      )
      .get(cursor, attachmentId) as BoardFileRecord | undefined;
  }

  stagedFiles(linkId: string, seq: number): BoardFileRecord[] {
    return this.db
      .prepare(
        `SELECT ${FILE_COLUMNS} FROM board_files
         WHERE direction = 'out' AND link_id = ? AND seq = ? ORDER BY file_key`,
      )
      .all(linkId, seq) as BoardFileRecord[];
  }

  allFiles(): BoardFileRecord[] {
    return this.db
      .prepare(`SELECT ${FILE_COLUMNS} FROM board_files`)
      .all() as BoardFileRecord[];
  }

  deleteFiles(paths: string[]): void {
    const remove = this.db.prepare('DELETE FROM board_files WHERE path = ?');
    this.db.transaction(() => {
      for (const path of paths) remove.run(path);
    })();
  }

  /**
   * Prune candidates: inbound files whose event is gone (or, at startup, never got one)
   * and staged files that are older than the cutoff, already sent (`seq <= last_seq`) or
   * whose link no longer exists.
   */
  prunableFiles(
    stagedBefore: number,
    unclaimedBefore: number,
  ): BoardFileRecord[] {
    return this.db
      .prepare(
        `SELECT ${FILE_COLUMNS} FROM board_files f
         WHERE (f.direction = 'in' AND (
                  (f.event_cursor IS NULL AND f.created_at < ?)
               OR (f.event_cursor IS NOT NULL AND NOT EXISTS
                     (SELECT 1 FROM board_events e WHERE e.cursor = f.event_cursor))))
            OR (f.direction = 'out' AND (
                  f.created_at < ?
               OR NOT EXISTS (SELECT 1 FROM board_links l WHERE l.link_id = f.link_id)
               OR f.seq <= (SELECT last_seq FROM board_links l WHERE l.link_id = f.link_id)))`,
      )
      .all(unclaimedBefore, stagedBefore) as BoardFileRecord[];
  }

  event(cursor: number): BoardEventRecord | undefined {
    const row = this.db
      .prepare(`SELECT ${EVENT_COLUMNS} FROM board_events WHERE cursor = ?`)
      .get(cursor) as EventRow | undefined;
    return row ? toEvent(row) : undefined;
  }

  clientEvents(
    clientId: string,
    after: number,
    limit: number,
  ): BoardEventRecord[] {
    return (
      this.db
        .prepare(
          `SELECT ${EVENT_COLUMNS} FROM board_events
           WHERE client_id = ? AND cursor > ? ORDER BY cursor LIMIT ?`,
        )
        .all(clientId, after, limit) as EventRow[]
    ).map(toEvent);
  }

  /** Highest cursor ever issued (AUTOINCREMENT survives pruning). */
  latestCursor(): number {
    const row = this.db
      .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'board_events'")
      .get() as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  /** Newest cursor issued to the client (never below its acked cursor after pruning). */
  newestClientCursor(clientId: string): number {
    const row = this.db
      .prepare(
        `SELECT MAX(COALESCE((SELECT MAX(cursor) FROM board_events WHERE client_id = ?), 0),
                COALESCE((SELECT acked_cursor FROM board_clients WHERE client_id = ?), 0)) AS cursor`,
      )
      .get(clientId, clientId) as { cursor: number | null };
    return row.cursor ?? 0;
  }

  /** Monotonic per client; returns the stored cursor. */
  ackClient(clientId: string, cursor: number): number {
    this.db
      .prepare(
        `UPDATE board_clients SET acked_cursor = MAX(acked_cursor, ?) WHERE client_id = ?`,
      )
      .run(cursor, clientId);
    const stored = this.db
      .prepare(
        'SELECT COALESCE(MAX(acked_cursor), 0) AS cursor FROM board_clients WHERE client_id = ?',
      )
      .get(clientId) as { cursor: number };
    return Math.max(cursor, stored.cursor);
  }

  setClock(cursor: number, clock: boolean): void {
    this.db
      .prepare('UPDATE board_events SET clock = ? WHERE cursor = ?')
      .run(clock ? 1 : 0, cursor);
  }

  /** First result wins; later ones only read it back. */
  setResult(cursor: number, result: BoardEventResult): boolean {
    return (
      this.db
        .prepare(
          'UPDATE board_events SET result = ? WHERE cursor = ? AND result IS NULL',
        )
        .run(JSON.stringify(result), cursor).changes > 0
    );
  }

  /** Unacked `board.message` events of one link (status text "N messages waiting"). */
  unackedMessages(linkId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM board_events e
         WHERE e.link_id = ? AND e.kind = 'board.message' AND e.result IS NULL
           AND e.cursor > COALESCE(
             (SELECT acked_cursor FROM board_clients WHERE client_id = e.client_id), 0)`,
      )
      .get(linkId) as { n: number };
    return row.n;
  }

  pendingEventsForClient(clientId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM board_events WHERE client_id = ? AND cursor > COALESCE(
           (SELECT acked_cursor FROM board_clients WHERE client_id = ?), 0)`,
      )
      .get(clientId, clientId) as { n: number };
    return row.n;
  }

  /** Clocked `board.message` events covered by an ack (🕓 removal candidates). */
  clockedAcked(clientId: string, upTo: number): BoardEventRecord[] {
    return (
      this.db
        .prepare(
          `SELECT ${EVENT_COLUMNS} FROM board_events
           WHERE client_id = ? AND kind = 'board.message' AND clock = 1
             AND result IS NULL AND cursor <= ? ORDER BY cursor`,
        )
        .all(clientId, upTo) as EventRow[]
    ).map(toEvent);
  }

  // ---- mirrored posts ------------------------------------------------------

  /** `board_posts` + `board_message_map` + `last_seq` in one transaction. */
  recordPost(
    linkId: string,
    seq: number,
    messages: { id: string; url: string }[],
    now: number,
  ): void {
    this.db
      .transaction(() => {
        this.db
          .prepare(
            'INSERT OR REPLACE INTO board_posts (link_id, seq, message_ids, created_at) VALUES (?, ?, ?, ?)',
          )
          .run(
            linkId,
            seq,
            JSON.stringify(messages.map((message) => message.id)),
            now,
          );
        const map = this.db.prepare(
          'INSERT OR REPLACE INTO board_message_map (message_id, link_id, seq, created_at) VALUES (?, ?, ?, ?)',
        );
        for (const message of messages) map.run(message.id, linkId, seq, now);
        this.db
          .prepare('UPDATE board_links SET last_seq = ? WHERE link_id = ?')
          .run(seq, linkId);
      })
      .immediate();
  }

  /** `board_message_map` lookup: a Discord message id → the board seq it came from. */
  seqForMessage(messageId: string, linkId: string): number | null {
    const row = this.db
      .prepare(
        'SELECT seq FROM board_message_map WHERE message_id = ? AND link_id = ?',
      )
      .get(messageId, linkId) as { seq: number } | undefined;
    return row?.seq ?? null;
  }

  /** A Discord message id that became board post `seq` (A4.3 result `posted`). */
  recordMessageMap(
    messageId: string,
    linkId: string,
    seq: number,
    now: number,
  ): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO board_message_map (message_id, link_id, seq, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(messageId, linkId, seq, now);
  }

  /** Discord message ids stored for one mirrored board post (replay responses). */
  postMessages(linkId: string, seq: number): string[] {
    const row = this.db
      .prepare(
        'SELECT message_ids FROM board_posts WHERE link_id = ? AND seq = ?',
      )
      .get(linkId, seq) as { message_ids: string } | undefined;
    return row ? (JSON.parse(row.message_ids) as string[]) : [];
  }

  // ---- sends in progress (never post twice) --------------------------------

  /** One Discord message of a post, by its content-derived nonce. */
  send(nonce: string):
    | {
        messageId: string | null;
        url: string | null;
        tries: number;
        startedAt: number;
      }
    | undefined {
    return this.db
      .prepare(
        `SELECT message_id AS messageId, url, tries, started_at AS startedAt
         FROM board_sends WHERE nonce = ?`,
      )
      .get(nonce) as ReturnType<BoardStore['send']>;
  }

  /** Written before the message goes out: without a message id its outcome is unknown. */
  beginSend(nonce: string, linkId: string, seq: number, now: number): void {
    this.db
      .prepare(
        `INSERT INTO board_sends (nonce, link_id, seq, tries, started_at) VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(nonce) DO UPDATE SET tries = tries + 1`,
      )
      .run(nonce, linkId, seq, now);
  }

  finishSend(nonce: string, message: { id: string; url: string }): void {
    this.db
      .prepare('UPDATE board_sends SET message_id = ?, url = ? WHERE nonce = ?')
      .run(message.id, message.url, nonce);
  }

  forgetSend(nonce: string): void {
    this.db.prepare('DELETE FROM board_sends WHERE nonce = ?').run(nonce);
  }

  deleteOldSends(cutoff: number): void {
    this.db.prepare('DELETE FROM board_sends WHERE started_at < ?').run(cutoff);
  }

  /** The smallest message total Discord refused in this server since `since`. */
  refusedBytes(guildId: string, since: number): number | undefined {
    const row = this.db
      .prepare('SELECT bytes FROM board_refusals WHERE guild_id = ? AND at > ?')
      .get(guildId, since) as { bytes: number } | undefined;
    return row?.bytes;
  }

  setRefusedBytes(guildId: string, bytes: number, now: number): void {
    this.db
      .prepare(
        `INSERT INTO board_refusals (guild_id, bytes, at) VALUES (?, ?, ?)
         ON CONFLICT(guild_id) DO UPDATE SET bytes = excluded.bytes, at = excluded.at`,
      )
      .run(guildId, bytes, now);
  }

  // ---- notices (rate-limited replies) -------------------------------------

  /** True when `key` may fire now; records it. */
  claimNotice(key: string, windowMs: number, now: number): boolean {
    const row = this.db
      .prepare('SELECT at FROM board_notices WHERE key = ?')
      .get(key) as { at: number } | undefined;
    if (row && now - row.at < windowMs) return false;
    this.db
      .prepare(
        `INSERT INTO board_notices (key, at) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET at = excluded.at`,
      )
      .run(key, now);
    return true;
  }

  // ---- pruning -------------------------------------------------------------

  deleteEvent(cursor: number): void {
    this.db.prepare('DELETE FROM board_events WHERE cursor = ?').run(cursor);
  }

  /** Acked events older than the cutoff. */
  deleteAckedBefore(cutoff: number): number {
    return this.db
      .prepare(
        `DELETE FROM board_events WHERE created_at < ? AND cursor <= COALESCE(
           (SELECT acked_cursor FROM board_clients WHERE client_id = board_events.client_id), 0)`,
      )
      .run(cutoff).changes;
  }

  /** Unacked events of `kind` older than the cutoff (oldest first), with or without result. */
  expiredUnacked(kind: BoardEventKind, cutoff: number): BoardEventRecord[] {
    return (
      this.db
        .prepare(
          `SELECT ${EVENT_COLUMNS} FROM board_events e
           WHERE e.kind = ? AND e.created_at < ?
             AND e.cursor > COALESCE(
               (SELECT acked_cursor FROM board_clients WHERE client_id = e.client_id), 0)
           ORDER BY e.cursor`,
        )
        .all(kind, cutoff) as EventRow[]
    ).map(toEvent);
  }

  /** Clients that never polled (or last polled) before the cutoff. */
  staleClients(cutoff: number): BoardClientRecord[] {
    return (
      this.db
        .prepare(
          `SELECT ${CLIENT_COLUMNS} FROM board_clients
           WHERE COALESCE(last_poll_at, created_at) < ?`,
        )
        .all(cutoff) as ClientRow[]
    ).map(toClient);
  }

  deleteClient(clientId: string): void {
    this.db
      .transaction(() => {
        this.db
          .prepare('DELETE FROM board_events WHERE client_id = ?')
          .run(clientId);
        this.db
          .prepare('DELETE FROM board_clients WHERE client_id = ?')
          .run(clientId);
      })
      .immediate();
  }

  deleteOldPosts(cutoff: number): void {
    this.db.prepare('DELETE FROM board_posts WHERE created_at < ?').run(cutoff);
    this.db
      .prepare('DELETE FROM board_message_map WHERE created_at < ?')
      .run(cutoff);
  }

  deleteClosedLinks(cutoff: number): void {
    this.db
      .prepare(
        `DELETE FROM board_links
         WHERE status IN ('detached','rejected') AND closed_at IS NOT NULL AND closed_at < ?`,
      )
      .run(cutoff);
  }

  deleteNotices(cutoff: number): void {
    this.db.prepare('DELETE FROM board_notices WHERE at < ?').run(cutoff);
  }

  countLiveLinks(status: LiveStatus): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM board_links WHERE status = ?')
      .get(status) as { n: number };
    return row.n;
  }
}
