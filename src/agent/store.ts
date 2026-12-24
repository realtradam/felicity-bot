import Database from 'better-sqlite3';

export type ChatStatus = 'open' | 'closed';
export type CloseReason =
  | 'command'
  | 'conversation_closed'
  | 'conversation_unavailable'
  | 'other'
  | 'thread_deleted'
  | 'channel_deleted'
  | 'guild_removed';
export type EventKind =
  'chat.open' | 'chat.message' | 'chat.stop' | 'chat.close';
export type Resolution = 'bound' | 'rejected' | 'already_open';

export interface ChatRecord {
  threadId: string;
  guildId: string;
  parentChannelId: string;
  status: ChatStatus;
  conversationId: string;
  title: string | null;
  model: string | null;
  cwd: string | null;
  headerMessageId: string | null;
  deletePromptMessageId: string | null;
  openCursor: number | null;
  closeReason: CloseReason | null;
  createdAt: number;
  closedAt: number | null;
}

export interface Participant {
  id: string;
  addedAt: number;
}

export interface NewEvent {
  kind: EventKind;
  guildId: string;
  channelId: string;
  threadId: string | null;
  conversationId: string | null;
  sourceMessageId: string | null;
  data: Record<string, unknown>;
  createdAt: number;
}

export interface StoredEvent extends NewEvent {
  cursor: number;
  resolution: Resolution | null;
}

interface EventRow {
  cursor: number;
  kind: EventKind;
  guild_id: string;
  channel_id: string;
  thread_id: string | null;
  conversation_id: string | null;
  source_message_id: string | null;
  data: string;
  resolution: Resolution | null;
  created_at: number;
}

const CHAT_COLUMNS = `
  thread_id AS threadId, guild_id AS guildId, parent_channel_id AS parentChannelId,
  status, conversation_id AS conversationId, title, model, cwd,
  header_message_id AS headerMessageId, delete_prompt_message_id AS deletePromptMessageId,
  open_cursor AS openCursor, close_reason AS closeReason,
  created_at AS createdAt, closed_at AS closedAt`;

export const EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;

function toEvent(row: EventRow): StoredEvent {
  return {
    cursor: row.cursor,
    kind: row.kind,
    guildId: row.guild_id,
    channelId: row.channel_id,
    threadId: row.thread_id,
    conversationId: row.conversation_id,
    sourceMessageId: row.source_message_id,
    data: JSON.parse(row.data) as Record<string, unknown>,
    resolution: row.resolution,
    createdAt: row.created_at,
  };
}

/** `agent.sqlite`: chat registry, participants, the bridge event feed and send idempotency. */
export class AgentStore {
  private readonly db: Database.Database;

  constructor(filename: string) {
    this.db = new Database(filename);
    try {
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('busy_timeout = 5000');
      this.db.pragma('foreign_keys = ON');
      this.migrate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** The shared handle; board tables live in the same file (see `BoardStore`). */
  get handle(): Database.Database {
    return this.db;
  }

  private migrate(): void {
    this.db
      .transaction(() => {
        const version = this.db.pragma('user_version', {
          simple: true,
        }) as number;
        if (version > 2)
          throw new Error(
            'Agent database was created by a newer Felicity version',
          );
        if (version === 0) this.createV1();
        // Always: databases already at version 2 may predate tables added to it later.
        this.createV2();
        this.db.pragma('user_version = 2');
      })
      .immediate();
  }

  private createV1(): void {
    this.db.exec(`
          CREATE TABLE chats (
            thread_id TEXT PRIMARY KEY,
            guild_id TEXT NOT NULL,
            parent_channel_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
            conversation_id TEXT NOT NULL,
            title TEXT,
            model TEXT,
            cwd TEXT,
            header_message_id TEXT,
            delete_prompt_message_id TEXT,
            open_cursor INTEGER,
            close_reason TEXT,
            created_at INTEGER NOT NULL,
            closed_at INTEGER
          );
          -- D23: at most one connected thread per conversation.
          CREATE UNIQUE INDEX chats_open_conversation
            ON chats(conversation_id) WHERE status = 'open';
          CREATE INDEX chats_prompt ON chats(delete_prompt_message_id);
          CREATE INDEX chats_parent ON chats(parent_channel_id);
          CREATE INDEX chats_guild ON chats(guild_id);
          CREATE TABLE chat_participants (
            thread_id TEXT NOT NULL REFERENCES chats(thread_id) ON DELETE CASCADE,
            user_id TEXT NOT NULL,
            added_by TEXT NOT NULL,
            added_at INTEGER NOT NULL,
            PRIMARY KEY (thread_id, user_id)
          );
          CREATE TABLE chat_events (
            cursor INTEGER PRIMARY KEY AUTOINCREMENT,
            kind TEXT NOT NULL,
            guild_id TEXT NOT NULL,
            channel_id TEXT NOT NULL,
            thread_id TEXT,
            conversation_id TEXT,
            source_message_id TEXT,
            data TEXT NOT NULL,
            resolution TEXT,
            created_at INTEGER NOT NULL
          );
          CREATE TABLE bridge_state (
            key TEXT PRIMARY KEY,
            value INTEGER NOT NULL
          );
          CREATE TABLE idempotency (
            key TEXT PRIMARY KEY,
            channel_id TEXT NOT NULL,
            result TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
        `);
  }

  /** Schema 2 is additive: the Minah message-board bridge (docs/agent-api.md §8). */
  private createV2(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS board_clients (
        client_id TEXT PRIMARY KEY, name TEXT NOT NULL,
        directory_at INTEGER, last_poll_at INTEGER, polling INTEGER NOT NULL DEFAULT 0,
        acked_cursor INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS board_directory (
        client_id TEXT NOT NULL REFERENCES board_clients(client_id) ON DELETE CASCADE,
        team_id TEXT NOT NULL, board_id TEXT NOT NULL, team_name TEXT NOT NULL, board_name TEXT NOT NULL,
        PRIMARY KEY (client_id, team_id, board_id));
      CREATE INDEX IF NOT EXISTS board_directory_board ON board_directory(board_id);
      CREATE TABLE IF NOT EXISTS board_links (
        link_id TEXT PRIMARY KEY, client_id TEXT NOT NULL, team_id TEXT NOT NULL, board_id TEXT NOT NULL,
        team_name TEXT NOT NULL, board_name TEXT NOT NULL, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL,
        guild_name TEXT NOT NULL, channel_name TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending','active','detached','rejected')),
        auto_mode TEXT NOT NULL DEFAULT 'notify' CHECK (auto_mode IN ('notify','all','none')),
        attached_by TEXT NOT NULL,
        source_message_id TEXT NOT NULL, pending_reply_id TEXT, count INTEGER NOT NULL DEFAULT 0,
        last_seq INTEGER NOT NULL DEFAULT 0, close_reason TEXT,
        created_at INTEGER NOT NULL, activated_at INTEGER, closed_at INTEGER);
      CREATE UNIQUE INDEX IF NOT EXISTS board_links_live_channel ON board_links(channel_id) WHERE status IN ('pending','active');
      CREATE UNIQUE INDEX IF NOT EXISTS board_links_live_board ON board_links(client_id, team_id, board_id) WHERE status IN ('pending','active');
      CREATE TABLE IF NOT EXISTS board_events (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT, client_id TEXT NOT NULL, link_id TEXT NOT NULL,
        kind TEXT NOT NULL, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, source_message_id TEXT,
        data TEXT NOT NULL, clock INTEGER NOT NULL DEFAULT 0, result TEXT, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS board_events_client ON board_events(client_id, cursor);
      CREATE TABLE IF NOT EXISTS board_posts (
        link_id TEXT NOT NULL, seq INTEGER NOT NULL, message_ids TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (link_id, seq));
      CREATE TABLE IF NOT EXISTS board_message_map (
        message_id TEXT PRIMARY KEY, link_id TEXT NOT NULL, seq INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS board_notices (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS board_files (
        path TEXT PRIMARY KEY, direction TEXT NOT NULL CHECK (direction IN ('in','out')),
        event_cursor INTEGER, link_id TEXT, seq INTEGER, file_key TEXT NOT NULL,
        name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS board_files_event ON board_files(event_cursor);
      CREATE INDEX IF NOT EXISTS board_files_post ON board_files(link_id, seq);
      CREATE TABLE IF NOT EXISTS board_sends (
        nonce TEXT PRIMARY KEY, link_id TEXT NOT NULL, seq INTEGER NOT NULL, tries INTEGER NOT NULL,
        started_at INTEGER NOT NULL, message_id TEXT, url TEXT);
      CREATE TABLE IF NOT EXISTS board_refusals (
        guild_id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, at INTEGER NOT NULL);
    `);
  }

  close(): void {
    this.db.close();
  }

  // ---- chats ---------------------------------------------------------------

  createChat(
    chat: Omit<
      ChatRecord,
      'status' | 'closeReason' | 'closedAt' | 'deletePromptMessageId'
    >,
  ): ChatRecord {
    this.db
      .prepare(
        `INSERT INTO chats (thread_id, guild_id, parent_channel_id, status, conversation_id,
           title, model, cwd, header_message_id, open_cursor, created_at)
         VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        chat.threadId,
        chat.guildId,
        chat.parentChannelId,
        chat.conversationId,
        chat.title,
        chat.model,
        chat.cwd,
        chat.headerMessageId,
        chat.openCursor,
        chat.createdAt,
      );
    return this.chat(chat.threadId)!;
  }

  chat(threadId: string): ChatRecord | undefined {
    return this.db
      .prepare(`SELECT ${CHAT_COLUMNS} FROM chats WHERE thread_id = ?`)
      .get(threadId) as ChatRecord | undefined;
  }

  chats(status: ChatStatus | 'all'): ChatRecord[] {
    if (status === 'open')
      return this.db
        .prepare(
          `SELECT ${CHAT_COLUMNS} FROM chats WHERE status = 'open' ORDER BY created_at`,
        )
        .all() as ChatRecord[];
    const where = status === 'closed' ? "WHERE status = 'closed'" : '';
    return this.db
      .prepare(
        `SELECT ${CHAT_COLUMNS} FROM chats ${where} ORDER BY created_at DESC LIMIT 200`,
      )
      .all() as ChatRecord[];
  }

  openChatForConversation(conversationId: string): ChatRecord | undefined {
    return this.db
      .prepare(
        `SELECT ${CHAT_COLUMNS} FROM chats WHERE conversation_id = ? AND status = 'open'`,
      )
      .get(conversationId) as ChatRecord | undefined;
  }

  chatByOpenCursor(cursor: number): ChatRecord | undefined {
    return this.db
      .prepare(`SELECT ${CHAT_COLUMNS} FROM chats WHERE open_cursor = ?`)
      .get(cursor) as ChatRecord | undefined;
  }

  chatByPrompt(messageId: string): ChatRecord | undefined {
    return this.db
      .prepare(
        `SELECT ${CHAT_COLUMNS} FROM chats WHERE delete_prompt_message_id = ?`,
      )
      .get(messageId) as ChatRecord | undefined;
  }

  openChatsWhere(column: 'guild_id' | 'parent_channel_id', id: string) {
    return this.db
      .prepare(
        `SELECT ${CHAT_COLUMNS} FROM chats WHERE ${column} = ? AND status = 'open'`,
      )
      .all(id) as ChatRecord[];
  }

  /** Returns false when the chat was not open (idempotent close). */
  closeChat(threadId: string, reason: CloseReason, now: number): boolean {
    return (
      this.db
        .prepare(
          `UPDATE chats SET status = 'closed', close_reason = ?, closed_at = ?
           WHERE thread_id = ? AND status = 'open'`,
        )
        .run(reason, now, threadId).changes > 0
    );
  }

  setDeletePrompt(threadId: string, messageId: string | null): void {
    this.db
      .prepare(
        'UPDATE chats SET delete_prompt_message_id = ? WHERE thread_id = ?',
      )
      .run(messageId, threadId);
  }

  updateChat(
    threadId: string,
    fields: { model?: string | null; cwd?: string | null },
  ): void {
    const current = this.chat(threadId);
    if (!current) return;
    this.db
      .prepare('UPDATE chats SET model = ?, cwd = ? WHERE thread_id = ?')
      .run(
        fields.model !== undefined ? fields.model : current.model,
        fields.cwd !== undefined ? fields.cwd : current.cwd,
        threadId,
      );
  }

  // ---- participants ---------------------------------------------------------

  participants(threadId: string): Participant[] {
    return this.db
      .prepare(
        `SELECT user_id AS id, added_at AS addedAt FROM chat_participants
         WHERE thread_id = ? ORDER BY added_at, user_id`,
      )
      .all(threadId) as Participant[];
  }

  isParticipant(threadId: string, userId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          'SELECT 1 FROM chat_participants WHERE thread_id = ? AND user_id = ?',
        )
        .get(threadId, userId),
    );
  }

  addParticipant(
    threadId: string,
    userId: string,
    addedBy: string,
    now: number,
  ): boolean {
    return (
      this.db
        .prepare(
          `INSERT OR IGNORE INTO chat_participants (thread_id, user_id, added_by, added_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(threadId, userId, addedBy, now).changes > 0
    );
  }

  removeParticipant(threadId: string, userId: string): boolean {
    return (
      this.db
        .prepare(
          'DELETE FROM chat_participants WHERE thread_id = ? AND user_id = ?',
        )
        .run(threadId, userId).changes > 0
    );
  }

  // ---- events --------------------------------------------------------------

  appendEvent(event: NewEvent): StoredEvent {
    const result = this.db
      .prepare(
        `INSERT INTO chat_events (kind, guild_id, channel_id, thread_id, conversation_id,
           source_message_id, data, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.kind,
        event.guildId,
        event.channelId,
        event.threadId,
        event.conversationId,
        event.sourceMessageId,
        JSON.stringify(event.data),
        event.createdAt,
      );
    return {
      ...event,
      cursor: Number(result.lastInsertRowid),
      resolution: null,
    };
  }

  events(after: number, limit: number): StoredEvent[] {
    return (
      this.db
        .prepare(
          'SELECT * FROM chat_events WHERE cursor > ? ORDER BY cursor LIMIT ?',
        )
        .all(after, limit) as EventRow[]
    ).map(toEvent);
  }

  event(cursor: number): StoredEvent | undefined {
    const row = this.db
      .prepare('SELECT * FROM chat_events WHERE cursor = ?')
      .get(cursor) as EventRow | undefined;
    return row ? toEvent(row) : undefined;
  }

  /** Highest cursor ever issued (AUTOINCREMENT survives pruning). */
  latestCursor(): number {
    const row = this.db
      .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'chat_events'")
      .get() as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  resolveEvent(cursor: number, resolution: Resolution): void {
    this.db
      .prepare('UPDATE chat_events SET resolution = ? WHERE cursor = ?')
      .run(resolution, cursor);
  }

  // ---- bridge state --------------------------------------------------------

  private state(key: string): number {
    const row = this.db
      .prepare('SELECT value FROM bridge_state WHERE key = ?')
      .get(key) as { value: number } | undefined;
    return row?.value ?? 0;
  }

  private setState(key: string, value: number): void {
    this.db
      .prepare(
        'INSERT INTO bridge_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
  }

  ackedCursor(): number {
    return this.state('acked_cursor');
  }

  /** Monotonic: lower cursors are ignored. Returns the stored cursor. */
  ack(cursor: number): number {
    const current = this.ackedCursor();
    if (cursor > current) this.setState('acked_cursor', cursor);
    return Math.max(cursor, current);
  }

  lastPollAt(): number {
    return this.state('last_poll_at');
  }

  setLastPollAt(now: number): void {
    this.setState('last_poll_at', now);
  }

  // ---- idempotency ---------------------------------------------------------

  idempotent(
    key: string,
    now: number,
  ): { channelId: string; result: unknown } | undefined {
    const row = this.db
      .prepare(
        'SELECT channel_id AS channelId, result FROM idempotency WHERE key = ? AND created_at > ?',
      )
      .get(key, now - IDEMPOTENCY_RETENTION_MS) as
      { channelId: string; result: string } | undefined;
    return row
      ? { channelId: row.channelId, result: JSON.parse(row.result) as unknown }
      : undefined;
  }

  saveIdempotent(
    key: string,
    channelId: string,
    result: unknown,
    now: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO idempotency (key, channel_id, result, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET channel_id = excluded.channel_id,
           result = excluded.result, created_at = excluded.created_at`,
      )
      .run(key, channelId, JSON.stringify(result), now);
  }

  /** Drop acked events past retention and expired idempotency keys. */
  prune(now: number): void {
    this.db
      .prepare('DELETE FROM chat_events WHERE cursor <= ? AND created_at < ?')
      .run(this.ackedCursor(), now - EVENT_RETENTION_MS);
    this.db
      .prepare('DELETE FROM idempotency WHERE created_at < ?')
      .run(now - IDEMPOTENCY_RETENTION_MS);
  }
}
