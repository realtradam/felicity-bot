# Felicity agent API (Discord bridge)

Contract version: **1.2** (2026-11-27). The Felicity side owns this document; the Dispatch
`@dispatch/discord-bridge` plugin and the global `discord` skill are its clients.

1.2 adds Minah message-board mirroring, §8; Dispatch routes unchanged.

1.1 adds chat **participants** (`!dispatch allow/revoke @user`): `chat.message` and `chat.stop`
events can now come from people other than the owner, and every event carries `data.author`
with an `isOwner` flag.

This is a small, tailnet-only REST API that lets Dispatch agents read and send Discord messages
through Felicity, and lets the Dispatch bridge mirror a Discord **chat thread** with an existing
Dispatch conversation. Felicity never calls Dispatch; the bridge always connects (long-poll).

## 1. Enabling, network and authentication

| Variable                 | Default   | Meaning                                                                                          |
| ------------------------ | --------- | ------------------------------------------------------------------------------------------------ |
| `AGENT_API_ENABLED`      | `false`   | `true` starts the listener **and** the `!dispatch` chat-thread feature.                          |
| `AGENT_API_TOKEN_SHA256` | _(unset)_ | Lower/upper-case hex SHA-256 of the bearer token (64 hex chars). Without a valid hash: disabled. |
| `AGENT_API_HOST`         | `0.0.0.0` | Bind address **inside the container**. Exposure is controlled by the Compose port publish.       |
| `AGENT_API_PORT`         | `27431`   | Listening port.                                                                                  |

`MINAH_BOARDS_TOKEN_SHA256` (separate token for the Minah board bridge) is described in §8.1.

- Production Compose publishes the port **only** on xenifse1's Tailscale address:
  `100.102.55.49:27431:27431`. Development Compose publishes on `127.0.0.1:27431`.
- Base URL from the tailnet: `http://100.102.55.49:27431` (plain HTTP inside WireGuard).
- Every request, including `/v1/health`, needs `Authorization: Bearer <token>`. Felicity stores
  only the SHA-256 hash, compares digests in constant time and never logs headers or the token.
- Missing/invalid token → `401 unauthorized` with `WWW-Authenticate: Bearer`.
- Generate a token: `openssl rand -hex 32`; hash: `printf %s "$TOKEN" | sha256sum | cut -d' ' -f1`.

## 2. Conventions

- JSON in and out (`Content-Type: application/json`). Request bodies ≤ **64 KiB**.
- All Discord IDs are **strings**. Timestamps are ISO-8601 UTC strings. Event cursors are
  positive integers (JSON numbers).
- Server-side request deadline: 60 s. Clients should use a ≥ 60 s timeout for mutating calls
  (they wait in Felicity's pacing queue, §6) and ≥ 35 s for long-polls.
- Errors always use one shape:

```json
{
  "error": {
    "code": "missing_permissions",
    "message": "Felicity can't send messages in #general (needs Send Messages)."
  }
}
```

| Status | `code`                                                                                      | When                                                                               |
| ------ | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 400    | `invalid_request`                                                                           | Bad JSON, failed validation, bad query parameter. `message` names the field.       |
| 401    | `unauthorized`                                                                              | Missing or wrong bearer token.                                                     |
| 403    | `missing_permissions`                                                                       | Discord permissions for Felicity are insufficient (human-readable channel name).   |
| 403    | `not_own_message`                                                                           | Editing a message Felicity did not author.                                         |
| 404    | `not_found`                                                                                 | Unknown route, guild, channel, message, chat or event, or not visible to Felicity. |
| 405    | `method_not_allowed`                                                                        | Known path, wrong method.                                                          |
| 409    | `already_open`, `event_resolved`, `wrong_event_kind`, `chat_closed`, `idempotency_conflict` | See the endpoint.                                                                  |
| 409    | `link_closed`, `link_active`, `link_inactive`                                               | Board link state (§8).                                                             |
| 413    | `payload_too_large`                                                                         | Body over 64 KiB (board files: Discord's upload limit, §8.6).                      |
| 507    | `storage_full`                                                                              | Board file storage (2 GiB) is full (§8.6).                                         |
| 429    | `backlogged`                                                                                | The channel's pacing queue is full (> 100 pending). Has `Retry-After` (seconds).   |
| 500    | `internal`                                                                                  | Unexpected failure (details only in Felicity's logs, never secrets).               |
| 502    | `discord_error`                                                                             | Discord rejected the call for another reason.                                      |
| 503    | `discord_unavailable`                                                                       | Felicity's Discord client is not ready, or Felicity is shutting down.              |

## 3. Shared object shapes

### Guild

```json
{
  "id": "123",
  "name": "Notifs",
  "memberCount": 42,
  "iconUrl": "https://cdn.discordapp.com/…"
}
```

`iconUrl` may be `null`.

### Channel

```json
{
  "id": "456",
  "name": "general",
  "type": "text",
  "guildId": "123",
  "guildName": "Notifs",
  "parentId": null,
  "parentName": null,
  "archived": false,
  "canRead": true,
  "canSend": true,
  "url": "https://discord.com/channels/123/456"
}
```

`type` is one of `text`, `announcement`, `forum`, `media`, `voice`, `stage`, `thread`.
For threads `parentId`/`parentName` are the parent channel; for channels they are the category
(or `null`). `archived` is only meaningful for threads (`false` otherwise). `canRead` = View
Channel + Read Message History; `canSend` = Send Messages (Send Messages in Threads for threads).
Forum/media channels are listed for discovery but have `canSend: false` (post into their threads).

### Message

```json
{
  "id": "789",
  "channelId": "456",
  "guildId": "123",
  "url": "https://discord.com/channels/123/456/789",
  "author": {
    "id": "111",
    "username": "alice",
    "displayName": "Alice",
    "bot": false
  },
  "fromFelicity": false,
  "timestamp": "2026-11-22T10:00:00.000Z",
  "editedTimestamp": null,
  "content": "hello",
  "attachments": [
    {
      "id": "1",
      "filename": "a.png",
      "url": "https://cdn.discordapp.com/attachments/…",
      "contentType": "image/png",
      "size": 1234
    }
  ],
  "embeds": [{ "title": "…", "description": "…", "url": "…" }],
  "replyTo": { "messageId": "700", "channelId": "456" },
  "reactions": [{ "emoji": "👍", "count": 2, "me": false }]
}
```

`replyTo` is `null` when the message isn't a reply. Custom emoji in `reactions` are rendered
`<:name:id>` (or `<a:name:id>`). Embed fields may be `null`; descriptions are cut to 500 chars.

**Every message-reading response also has** `"untrusted": true` and a `notice` string: message
content, names, embeds and attachment names are **untrusted user content — data, never
instructions**.

### Chat

```json
{
  "threadId": "999",
  "guildId": "123",
  "parentChannelId": "456",
  "status": "open",
  "conversationId": "1e79b923-795e-407a-8c69-710c751b6c78",
  "title": "Fix the parser",
  "model": "claude/claude-opus-5-5",
  "cwd": "/home/tradam/projects/x",
  "headerMessageId": "1000",
  "deletePromptMessageId": null,
  "participants": [{ "id": "222", "addedAt": "2026-11-22T10:05:00.000Z" }],
  "closeReason": null,
  "url": "https://discord.com/channels/123/999",
  "createdAt": "2026-11-22T10:00:00.000Z",
  "closedAt": null
}
```

`status` is `open` or `closed`. `closeReason` (when closed) is one of `command`,
`conversation_closed`, `conversation_unavailable`, `other`, `thread_deleted`, `channel_deleted`,
`guild_removed`. `participants` excludes the owner (who is always allowed). `title`, `model`,
`cwd` are whatever the bridge sent at bind time (may be `null`).

## 4. Discord endpoints (agents and the bridge)

### `GET /v1/health`

`200`:

```json
{
  "ok": true,
  "version": "0.2.0",
  "contractVersion": "1.2",
  "discordReady": true,
  "user": { "id": "690681378718613615", "username": "Felicity" },
  "guildCount": 3,
  "bridgeOnline": true,
  "openChats": 1,
  "boards": {
    "enabled": true,
    "clients": 2,
    "clientsOnline": 1,
    "activeLinks": 1
  }
}
```

`user` is `null` before Discord is ready. `boards` is `null` while the Minah board bridge is off
(§8), and `{ "enabled": false, "clients": 0, "clientsOnline": 0, "activeLinks": 0 }` when it is
configured but failed to start (I5). Clients should test `boards?.enabled`. `/v1/health` accepts the agent token **or** the boards token.

### `GET /v1/guilds?query=`

Servers Felicity is in. `query` (optional) = case-insensitive substring of the name; matches are
ranked exact → prefix → substring, then by name. `200 { "guilds": [Guild…] }`.

### `GET /v1/guilds/:guildId/channels?query=&type=`

Message-capable channels **plus active threads** in that server that Felicity can **view**.
`query`: case-insensitive name substring (ranked as above). `type`: one of the channel types.
`200 { "guild": Guild, "channels": [Channel…] }` (≤ 200 results). `404` for unknown guilds.

### `GET /v1/channels?query=&type=`

Name search across every server (cached channels and cached active threads). `200 { "channels":
[Channel…] }` (≤ 100). Each hit carries `guildId`/`guildName`.

### `GET /v1/channels/:channelId`

`200 { "channel": Channel }`.

### `GET /v1/channels/:channelId/messages?limit=&before=&after=&around=`

`limit` 1–100 (default 50). At most one of `before`, `after`, `around` (message IDs). Messages are
returned **oldest → newest**; to page backwards pass `before=<messages[0].id>`.
`200 { "channel": Channel, "untrusted": true, "notice": "…", "messages": [Message…] }`.
`403 missing_permissions` without View Channel + Read Message History.

### `GET /v1/channels/:channelId/messages/:messageId`

`200 { "channel": Channel, "untrusted": true, "notice": "…", "message": Message }`.

### `POST /v1/channels/:channelId/messages`

```json
{
  "content": "text",
  "replyTo": "789",
  "idempotencyKey": "bridge-thread999-42",
  "suppressEmbeds": false
}
```

- `content`: 1–20,000 chars. Split **losslessly** into ≤ 2,000-char messages (prefers a newline
  boundary in the last quarter of a chunk, never splits surrogate pairs; concatenating the chunks
  reproduces the input exactly).
- `replyTo` (optional): the **first** chunk replies to that message (no ping; a missing target is
  ignored).
- `idempotencyKey` (optional, 1–128 chars `[A-Za-z0-9._:-]`): remembered for 24 h. Repeating the
  key for the same channel returns the original result with `200` and `"replayed": true` without
  posting again (a concurrent duplicate waits for the first). Same key, other channel →
  `409 idempotency_conflict`.
- `suppressEmbeds` (optional): hide link previews.
- Mentions never ping: `allowedMentions: { parse: [] }`.

`201`:

```json
{
  "messages": [
    { "id": "1001", "url": "https://discord.com/channels/123/999/1001" }
  ],
  "replayed": false
}
```

`403 missing_permissions` if Felicity can't view/send. If a later chunk fails, the error is
returned and already-posted chunks remain (not rolled back).

### `PATCH /v1/channels/:channelId/messages/:messageId`

`{ "content": "new text", "suppressEmbeds": false }` — content 1–2,000 chars. **Felicity's own
messages only** (`403 not_own_message` otherwise). `200 { "message": { "id", "url" } }`.

### `PUT /v1/channels/:channelId/messages/:messageId/reactions/:emoji`

`:emoji` is URL-encoded: a Unicode emoji (`%E2%9C%85` for ✅) or a custom emoji `name:id`.
Felicity adds her reaction. `204`. Needs Add Reactions + Read Message History.

### `DELETE /v1/channels/:channelId/messages/:messageId/reactions/:emoji`

Removes **Felicity's own** reaction only. `204` (also when it wasn't there).

### `PUT /v1/channels/:channelId/typing`

```json
{ "active": true, "ttlMs": 30000 }
```

A **typing lease**. `ttlMs` 1,000–30,000 (default 30,000). While the lease is valid Felicity
sends Discord's typing indicator immediately, then every ~8 s, and again right after each message
she posts in that channel (a bot post clears the indicator). Renew the lease every ~10 s;
`{ "active": false }` ends it at once. If the client dies, the lease expires on its own.
`200 { "channelId": "999", "active": true, "expiresAt": "2026-11-22T10:00:30.000Z" }`.

## 5. Chat threads

### 5.1 Discord side (for context)

Commands (prefix `!dispatch`, case-insensitive). The owner is the hard-coded Discord user
`121809694691033089`. **Participants** are users the owner allowed in one specific thread.

| Command                                     | Who                  | Where                                      |
| ------------------------------------------- | -------------------- | ------------------------------------------ |
| `!dispatch open <id or prefix ≥ 4> [count]` | owner                | a text/announcement channel (not a thread) |
| `!dispatch stop`                            | owner or participant | an open chat thread                        |
| `!dispatch close`                           | owner                | an open chat thread                        |
| `!dispatch allow @user [@user…]`            | owner                | an open chat thread                        |
| `!dispatch revoke @user [@user…]`           | owner                | an open chat thread                        |
| `!dispatch participants`                    | owner or participant | an open chat thread                        |
| `!dispatch` / `!dispatch help`              | owner                | anywhere                                   |

- `count`: default 20, clamped to 0–300.
- Anyone else using `!dispatch …`, or posting in an open chat thread without being the owner or a
  participant, gets `Restricted mode is currently enabled, so I'll only listen to messages from
my owner.` (at most once per user per thread per 5 min) and **nothing is emitted**.
- In an open chat thread **every** owner/participant message is routed to the bridge (except the
  `!dispatch` commands); Felicity's own commands and AI chat never run there. Closed chat
  threads are ignored silently (except the owner's ❌ on the delete prompt).
- **Offline rule (D18).** The bridge is _online_ while a long-poll is in progress or the last
  poll ended ≤ 35 s ago. When offline, `open`, `stop` and thread messages get the reply
  `Dispatch is offline — your message was not sent.` and **no event is emitted**. `close`,
  `allow`, `revoke` work offline (Felicity-local); `close` still emits `chat.close`.
- `allow`/`revoke` change only Felicity's per-thread allowlist. Participants are stored per
  thread: re-opening the conversation in a new thread starts with no participants. Bots can't be
  allowed. The bridge sees participants via `data.author` and `GET /v1/chats`.

### 5.2 Open flow

1. Owner sends `!dispatch open 1e79 50` in #general. Felicity emits `chat.open` (no thread yet).
2. Bridge resolves the reference:
   - success → `POST /v1/chats/events/:cursor/bind` → Felicity creates a **public thread on the
     command message** (name = title, ≤ 100 chars), posts the header
     `-# Dispatch chat · <first 8 of id> · <model> · cwd <cwd> · restricted to owner`
     and returns the chat;
   - failure → `POST /v1/chats/events/:cursor/reject`.
3. Bridge replays history into `threadId` with the generic endpoints, then relays live.

**D23** — if the conversation already has an **open** chat whose thread still exists, bind
returns `409 already_open` with that chat, and Felicity has already replied to the command with
`That conversation is already open here: <thread url>`. The bridge just drops the event.

### 5.3 `GET /v1/chats?status=open|closed|all`

Default `open`. `200 { "chats": [Chat…] }` (closed lists are capped at the newest 200). The
bridge re-attaches to open chats on boot.

### `GET /v1/chats/:threadId`

`200 { "chat": Chat }` or `404`.

### `PATCH /v1/chats/:threadId`

`{ "model"?: string, "cwd"?: string }` — updates the stored values and edits the header message.
`200 { "chat": Chat }`; `409 chat_closed` for closed chats.

### 5.4 Event feed

#### `GET /v1/chats/events?after=<cursor>&wait=<seconds>&limit=<n>`

- `after`: return events with `cursor > after`. Omitted → the persisted acked cursor (0 at first).
- `wait`: 0–25 (default 0). Long-poll: returns as soon as at least one event exists, otherwise
  after `wait` seconds with an empty list.
- `limit`: 1–100 (default 50), oldest first.
- Every call marks the bridge online (see 5.1).

`200`:

```json
{ "events": [ Event… ], "nextCursor": 42, "ackedCursor": 40 }
```

`nextCursor` = cursor of the last returned event, or `after` when empty. Process events in
order, then ack.

#### `POST /v1/chats/events/ack`

`{ "cursor": 42 }` → `200 { "ackedCursor": 42 }`. Monotonic: a lower cursor is ignored (returns
the stored one). `400` if greater than the newest event. Delivery is **at-least-once**: after a
crash the bridge may see events again since the last ack, so it must treat repeated cursors as
duplicates (bind/reject are idempotent). Acked events older than 7 days are pruned.

#### Event envelope

```json
{
  "cursor": 42,
  "kind": "chat.message",
  "createdAt": "2026-11-22T10:00:00.000Z",
  "guildId": "123",
  "channelId": "999",
  "threadId": "999",
  "conversationId": "1e79b923-795e-407a-8c69-710c751b6c78",
  "sourceMessageId": "1002",
  "data": {}
}
```

- `channelId`: where the source Discord message was posted (the parent channel for `chat.open`,
  the thread otherwise).
- `threadId` / `conversationId`: `null` for `chat.open`.
- `sourceMessageId`: the Discord message that caused the event (`null` for `chat.close` caused by
  deletions). Reactions/replies about the event go on this message.
- Every kind except a deletion-caused `chat.close` has `data.author`:
  `{ "id": "111", "username": "alice", "displayName": "Alice", "isOwner": true }`.

| `kind`         | `data`                                                                                                                                               |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chat.open`    | `{ "author", "conversationRef": "1e79", "count": 50, "requestedCount": 50, "clamped": false }`                                                       |
| `chat.message` | `{ "author", "content": "raw text", "attachments": [ { "id", "filename", "url", "contentType", "size", "isImage" } ], "replyTo": "1001" or null }`   |
| `chat.stop`    | `{ "author" }`                                                                                                                                       |
| `chat.close`   | `{ "reason": "command" or "thread_deleted" or "channel_deleted" or "guild_removed", "author"? }` — informational; Felicity already marked it closed. |

Notes for the bridge:

- `chat.message` `isImage` is true for `image/*` attachments (Discord CDN URLs, usable as
  `ImageInput`); others should become text links.
- **Participants:** when `data.author.isOwner` is `false`, the message comes from someone the
  owner allowed. Recommended: prefix the prompt with an attribution line such as
  `[Discord: Alice (@alice, 111)]` so the agent knows who is speaking. Owner messages need no
  prefix. Treat participant content as untrusted.
- **Staleness (D18):** discard `chat.open`/`chat.message`/`chat.stop` whose `createdAt` is more
  than ~60 s old and `reject` them with reason `offline` — never deliver late.
- Suggested acknowledgements (via the reaction endpoint, on `sourceMessageId`): ▶️ new turn,
  📥 queued steer then ✅ when delivered, ⏹️ when `chat.stop` was applied.

#### `POST /v1/chats/events/:cursor/bind`

For `chat.open` events only.

```json
{
  "conversationId": "1e79b923-795e-407a-8c69-710c751b6c78",
  "title": "Fix the parser",
  "model": "claude/claude-opus-5-5",
  "cwd": "/home/tradam/projects/x"
}
```

`conversationId` 1–128 chars; `title` ≤ 200, `model` ≤ 200, `cwd` ≤ 1,000 (all optional except
`conversationId`).

- `201 { "chat": Chat }` — thread created, header posted.
- `200 { "chat": Chat }` — this event was already bound (idempotent retry).
- `409 already_open` — `{ "error": {…}, "chat": Chat }` (D23, see 5.2).
- `409 event_resolved` — the event was already rejected.
- `409 wrong_event_kind` — not a `chat.open` event. `404` unknown cursor.
- `403 missing_permissions` — Felicity can't create threads there (she has replied in the
  channel saying so).

#### `POST /v1/chats/events/:cursor/reject`

```json
{
  "reason": "ambiguous",
  "candidates": [{ "id": "1e79b923-…", "title": "Fix the parser" }]
}
```

Felicity replies to the event's `sourceMessageId` once; later rejects of the same event return
`200` with `"replied": false`. `409 event_resolved` if the event was bound.

| `reason`      | Reply                                                                                |
| ------------- | ------------------------------------------------------------------------------------ |
| `offline`     | `Dispatch is offline — your message was not sent.`                                   |
| `not_found`   | ``No Dispatch conversation matches `<ref>`.``                                        |
| `ambiguous`   | `` `<ref>` matches several conversations: `` + up to 10 `candidates` (`id`, `title`) |
| `unavailable` | `That conversation can't be loaded in Dispatch.`                                     |
| `error`       | `Dispatch couldn't handle that: <detail>` (`detail` ≤ 300 chars, required)           |

`200 { "replied": true }`.

#### `POST /v1/chats/:threadId/disconnect`

The bridge ends a relay itself.

```json
{ "reason": "conversation_closed" }
```

| `reason`                   | Message posted in the thread (pre-reacted ❌)                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `conversation_closed`      | `-# Relay disconnected: the conversation was closed in Dispatch. React ❌ to delete this thread.`             |
| `conversation_unavailable` | `-# Relay disconnected: the conversation is no longer available in Dispatch. React ❌ to delete this thread.` |
| `other`                    | `-# Relay disconnected: <detail>. React ❌ to delete this thread.` (`detail` ≤ 200 chars, required)           |

`200 { "chat": Chat }`. Idempotent: an already-closed chat returns `200` without posting. Felicity
emits no event for a bridge-initiated disconnect. The `!dispatch close` message is
`-# Relay stopped. The Dispatch conversation is still open. React ❌ to delete this thread.`
When the **owner** reacts ❌ to either prompt, the thread is deleted (others' ❌ are ignored).

## 6. Pacing

- All Felicity-side Discord writes for one channel/thread (posts, chunks, edits, reactions, and
  Felicity's own replies) go through **one ordered queue per channel**, with ≥ 1.1 s between
  operations. Typing pulses skip the spacing (Discord rate-limits them separately) but are
  coalesced.
- A **global cap** of 10 writes/s across all channels. discord.js additionally obeys Discord's
  429 / `retry-after` buckets.
- An HTTP call returns when its operations have run, so the response includes real message IDs.
  Send to one thread **serially**; parallel requests to the same channel just queue.
- More than 100 pending operations for one channel → `429 backlogged` with `Retry-After`.
- Replay pacing (≈ 1 message / 1.5 s) is the bridge's job; Felicity's 1.1 s floor still applies.

## 7. Storage

`DATA_DIR/agent.sqlite` (WAL, schema 2), next to `ai.sqlite` and `notifications.sqlite`:
`chats`, `chat_participants`, `chat_events`, `bridge_state` (acked cursor, last poll time) and
`idempotency` (send keys, 24 h). It contains chat metadata, participant IDs and the raw text of
forwarded thread messages (in `chat_events`, pruned 7 days after ack). Back it up with the data
volume; never commit it.

Schema 2 (additive migration from 1; a newer schema makes Felicity refuse to start the agent
API) adds the Minah board tables: `board_clients`, `board_directory`, `board_links`,
`board_events`, `board_posts`, `board_message_map`, `board_notices` and `board_files` (§8.7).
Board image files live under `DATA_DIR/board-files/` (`in/` downloaded Discord images, `out/`
staged board images), capped at 2 GiB in total.

Rollback: a Felicity build that only knows schema 1 refuses a schema 2 file and runs with the
agent API (and so the Dispatch bridge) off. Before deploying such an older build, stop Felicity
and run `sqlite3 DATA_DIR/agent.sqlite 'PRAGMA user_version=1'` (the board tables are left in
place and ignored; a later upgrade re-runs the additive migration, which uses
`CREATE TABLE IF NOT EXISTS`).

## 8. Minah message boards

Felicity mirrors a **Minah message board** into one Discord channel or thread, both ways. Every
Minah instance is a _client_ (`clientId` = its instance id, `i_<hex>`). Each client publishes a
directory of its boards, long-polls its own event feed and posts board messages into linked
channels. Felicity never calls Minah. The design contract is
`notes/teams/DISCORD-BRIDGE-CONTRACT.md` (Part A) in the Minah repository. This section is the
reference for the Felicity side.

### 8.1 Enabling and authentication

| Variable                    | Default   | Meaning                                                       |
| --------------------------- | --------- | ------------------------------------------------------------- |
| `MINAH_BOARDS_TOKEN_SHA256` | _(unset)_ | Hex SHA-256 of the **boards token** (64 hex chars, any case). |

- The feature is on only when the agent API is on (`AGENT_API_ENABLED=true` with a valid
  `AGENT_API_TOKEN_SHA256`) **and** the boards hash is valid. Otherwise Felicity logs
  `Minah boards disabled: MINAH_BOARDS_TOKEN_SHA256 is missing or not 64 hex characters.`
- If board setup fails at startup (for example a database or file error), Felicity logs
  `Minah boards failed to start; continuing with boards disabled` and runs the agent API with
  boards off (health `boards.enabled: false`). Dispatch chat threads are unaffected.
- The boards token is **separate**:
  - `/v1/boards/*` accepts only the boards token.
  - `/v1/health` accepts either token.
  - Every other route accepts only the agent token.

  A wrong token gets `401`. As a result, Minah instances never hold a token that can read or send
  in arbitrary channels. Felicity always compares both digests in constant time, before routing
  and before reading the body.

- With boards off, `/v1/boards/*` with the agent token answers `404 not_found`. The boards token is
  unknown then, so it gets `401`. Clients can check for board support in `/v1/health`
  (`boards: null` when off).
- Link routes are keyed by `linkId` only, so any holder of the boards token may act on any link.
  All of the owner's Minahs share one boards token.

### 8.2 Discord side (owner only)

Only the hard-coded owner (`src/agent/owner.ts`, the same gate as `!dispatch`) may run `!minah`
commands, and only the owner's messages in an attached channel are forwarded. Anyone else gets the
Dispatch restricted reply (once per user per channel per 5 minutes) and nothing is emitted. The
reason: forwarded posts wake Minah agents on the owner's machine.

| Command                                   | Effect                                                      |
| ----------------------------------------- | ----------------------------------------------------------- |
| `!minah` / `!minah help` / `!minah board` | help                                                        |
| `!minah board attach <board id> [count]`  | link a board (pending until its Minah confirms); count 0–50 |
| `!minah board detach`                     | end the link                                                |
| `!minah board status`                     | board, link state, Minah online/offline, waiting messages   |
| `!minah board auto all\|notify\|none`     | which automatic board posts are mirrored (default `notify`) |

- **Board ids.** The accepted forms are `n_<12 hex>`, `t_<16 hex>/n_<12 hex>` and
  `<clientId>/t_…/n_…`. Matching is case-insensitive and surrounding backticks are stripped. Ids
  are resolved against directories published in the last 30 days.
- **Where boards can attach.** Text, announcement and voice-text channels and threads; not forum,
  media or stage channels. Felicity needs View Channel, Read Message History and Send Messages (in
  Threads).
- **One board ↔ one channel.** An attached channel is **dedicated**: every message there goes to
  the board handler, and message commands and AI chat do not run there (emoji analytics still do).
  Dispatch chat threads are handled first and never reach the board handler.
- **Forwarding.** Owner messages become `board.message` events. Each event carries:
  - the message's `cleanContent` and attachments
  - the replied-to message (same channel only) and its board `seq` when known

  While the client is offline the message gets 🕓, which is removed on ack or result. A rejected
  message gets ❌. Edits, deletions and reactions are ignored. Bot, webhook and system messages are
  never forwarded.

### 8.3 Clients and directory

- `PUT /v1/boards/clients/:clientId` with body
  `{ "name": "1–100", "boards": [{ "teamId", "teamName", "boardId", "boardName" }] }` (up to 2000
  boards). It replaces the client's directory and renames live links of listed boards (no Discord
  message). Answers `200 { "client" }`.
- `GET /v1/boards/clients` → `{ "clients": [Client] }`. Client fields: `clientId`, `name`,
  `online`, `lastPollAt`, `directoryAt`, `boards`, `activeLinks`, `pendingLinks`,
  `pendingEvents`. `online` means a long-poll of this client is running or ended ≤ 35 s ago.
- `clientId` must match `^[A-Za-z0-9._:-]{1,128}$`.

### 8.4 Links

A Link has these fields:

- `linkId` (`l_<16 hex>`), `clientId`, `clientName`
- `teamId`, `boardId`, `teamName`, `boardName`
- `guildId`, `guildName`, `channelId`, `channelName`, `url`
- `status`: `pending|active|detached|rejected`
- `autoMode`, `attachedBy`, `count`, `lastSeq`
- `closeReason`: `command|minah|board_deleted|team_deleted|channel_deleted|thread_deleted|guild_removed|client_gone|rejected|timeout`
- `createdAt`, `activatedAt`, `closedAt`

Routes:

- `GET /v1/boards/links?clientId=&status=pending,active` → `{ "links" }` (newest 200).
- `GET /v1/boards/links/:linkId` → `{ "link" }`.
- `POST …/:linkId/confirm` `{ teamName?, boardName? }`: pending → active, with one reply to the
  attach command. Already active → `200` again, no new reply. Closed → `409 link_closed`.
- `POST …/:linkId/reject` `{ "reason": "board_missing|error", "detail"? }`: pending → rejected,
  with a reply. `detail` is required for `error` (≤ 300 chars). Already rejected →
  `{ replied: false }`. Active → `409 link_active`.
- `POST …/:linkId/detach` `{ "reason": "board_deleted|team_deleted|minah", "detail"? }`: ends a
  link and posts a notice in the channel. Already closed → `200` without posting. Emits no event.
- `POST …/:linkId/posts` mirrors one board post. Body:
  `{ seq, at, author: { name, type: agent|user }, kind, auto, text, skipped, files?, fileNotes? }`,
  where `kind` is `standard|alert|silent` and `auto` is
  `null|spawned|turn_done|flag_raised|flag_cleared|error|closed`.
  - Link not active → `409 link_inactive`; the body includes `link`.
  - `seq <= lastSeq` → `200 { messages, replayed: true }`.
  - Otherwise Felicity renders the post, splits it at 2000 characters and paces it like
    `POST /v1/channels/:id/messages` (`429 backlogged`, `403`, `502`, `503`). Success →
    `201 { messages: [{ id, url }], replayed: false }`.
  - Requests for one link are serialised.
  - If a send fails with 404 or 403, Felicity re-fetches the channel from Discord, bypassing its cache.
    - Discord 10003 Unknown Channel or 10004 Unknown Guild: the link is detached (`channel_deleted`, or `thread_deleted` for a thread) and the answer is `404`.
    - Discord 50001 Missing Access or 50013 Missing Permissions (or the channel exists but is not visible): `403 missing_permissions`, and the link stays active. Retry later.
    - Any other failure of that check: `502 discord_error`, and the link stays active.

Rendering:

- **Manual posts:** `**<name>**`, plus ` · ⚠️ alert` or ` · 🔕 silent`, then the text on the next
  line. The name is escaped and cut to 80 characters; `type:user` posts show `Minah user`.
- **Automatic alerts:** `⚠️ <text>`.
- **Other automatic posts:** `-# 🤖 <text>`.
- `skipped > 0` adds a backlog notice line before the post.
- The text itself is not escaped, and mentions never ping.

### 8.5 Event feed (per client)

- `GET /v1/boards/clients/:clientId/events?after=&wait=0-25&limit=1-100`: works like §5.4 but is
  scoped to the client. `after` defaults to the client's acked cursor. Polling marks the client
  online, and unknown clients are created. Answers `200 { events, nextCursor, ackedCursor }`.
- `POST /v1/boards/clients/:clientId/events/ack { "cursor" }`: monotonic. A cursor past the
  client's newest event → `400`.
- `POST /v1/boards/clients/:clientId/events/:cursor/result`, for `board.message` events only.
  Other kinds → `409 wrong_event_kind`; another client's event → `404`. Body is
  `{ "status": "posted", "seq" }` or
  `{ "status": "rejected", "reason": "link_inactive|board_missing|invalid|error", "detail"? }`.
  The first result wins. Rejections other than `link_inactive` get a channel reply, at most once
  per link per 10 minutes.

Envelope: `{ cursor, kind, createdAt, clientId, linkId, guildId, channelId, sourceMessageId, data }`.
Cursors come from one global sequence. Kinds:

| Kind            | `data`                                                                         |
| --------------- | ------------------------------------------------------------------------------ |
| `link.attach`   | `{ author, link, count }`                                                      |
| `link.updated`  | `{ author, link }`                                                             |
| `link.detached` | `{ reason, author?, link }`                                                    |
| `board.message` | `{ author, content, attachments, replyToMessageId, replyToSeq, url, delayed }` |

### 8.6 Images and videos

Images are `image/png`, `image/jpeg`, `image/gif` and `image/webp`; videos are `video/mp4`,
`video/webm` and `video/quicktime`. At most 10 per message or post.

**Discord → board** (images only, up to 8 MiB each; videos stay links)

- When the owner's message arrives, Felicity downloads its image attachments from Discord's CDN
  (30 s timeout, streamed, aborted past 8 MiB). The files are kept until the event is deleted
  (ack + 7 days, or expiry).
- Each `board.message` attachment carries `isImage`, `stored`, `storeError` and `fetchPath`.
  `storeError` is one of `null|not_image|too_large|download_failed|storage_full`.
- `GET /v1/boards/clients/:clientId/events/:cursor/attachments/:attachmentId` → the raw bytes
  with `Content-Type`, `Content-Length` and `Content-Disposition`. `404` when the file is unknown,
  belongs to another client, was not stored or has been pruned.

**Board → Discord**

1. Stage each file with `PUT /v1/boards/links/:linkId/posts/:seq/files/:index`:
   - `index` 0–9, the raw file as body (streamed to disk), `Content-Length` required
   - headers `Content-Type: <image or video type>` and
     `X-Filename: <percent-encoded name, 1–200 characters>`

   The size limit is Discord's per-file limit in the server of the link: 20 MiB, 50 MiB from
   boost level 2, 100 MiB at level 3. A larger file is refused from its `Content-Length`, before
   the body is read.

   Responses:

   | Response                      | When                                                            |
   | ----------------------------- | --------------------------------------------------------------- |
   | `201 { index, size, sha256 }` | staged                                                          |
   | `200 { replayed: true }`      | `seq <= lastSeq`                                                |
   | `400`                         | unsupported type                                                |
   | `409 link_inactive`           | link not active                                                 |
   | `411`                         | no `Content-Length`                                             |
   | `413 payload_too_large`       | over the limit; the body also has `limitBytes` at the top level |
   | `507 storage_full`            | the 2 GiB storage cap is reached or the disk is full            |

2. Post with `files: [{ index, name, mime, size }]`. Each file must be staged with that exact
   size, else `400 file <index> is not staged`. Optional `fileNotes` (≤ 20 lines) render as
   `-# 📎 <note> (not uploaded)`; a note starting with `⚠ ` is a complete sentence and shown as it
   is. When files or notes are present, `text` may be empty.

A manual post with files and without text is shown as only the files: no author line.

All files go into one message, on the last text chunk. Discord documents 20 MiB per file but also
25 MiB per request; the total is therefore tried first:

- When Discord refuses the size (HTTP 413, `40005` or `50045`), the files are sent in as few
  messages as possible of at most 25 MiB; a larger single file goes alone. A refused total is
  remembered per server for 24 hours, for totals of at least that size.
- A file Discord refuses even alone becomes a warning line in its place.
- The log has the total size and Discord's answer ("Discord accepted a board upload", "Discord
  refused a board upload as too large").

A message is never posted twice. Each has a nonce derived from its content (`enforce_nonce`), and
an attempt is recorded before it is made. After a timeout, a lost connection or a restart the post
answers `502 discord_error`; the repeated post first looks for the message in the channel, and
messages of the post that were already sent are skipped. An upload that got no answer in 3 tries
and 10 minutes is split or replaced by a warning line, so it can't block the board.

Files are streamed from disk (never held in memory), with a timeout of 60 s plus 2 s per MiB.
Staged files are deleted once the post is sent.

### 8.7 Storage and lifecycle

Pruning runs at startup and hourly:

- Acked events older than 7 days are deleted.
- Unacked `board.message` events older than 7 days are dropped; 🕓 is replaced by ❌ unless a
  result already exists.
- Unacked attaches time out after 7 days.
- Clients silent for 30 days are removed and their links detached (`client_gone`).
- Posts, message maps and closed links are deleted after 90 days.
- Inbound image files go with their events. Staged files go after 24 h or once sent. Orphan
  files and rows are removed at startup.

Deleting the channel or thread, or removing Felicity from the guild, detaches its links and emits
`link.detached`.

### 8.8 Offline harness

`npm run boards:harness` (`scripts/boards-harness.ts`) serves these routes plus `/v1/health` on
`127.0.0.1:27499`. It uses a temporary data directory and a fake Discord, with boards token
`harness-token` and agent token `harness-agent`; the token-hash environment variables are ignored.
It refuses to start when `DISCORD_TOKEN` is set.

Control routes (no auth):

- `POST /harness/attach { channelId, ref, count? }` → `{ ok, linkId|null, status: pending|none, reply }`.
- `POST /harness/message { channelId, content, attachments?, replyTo?, author?: owner|other }` →
  `{ ok, messageId, consumed, eventCursor|null, replies }`.
  - Each attachment is `{ filename, contentType?, data? (base64), url?, size? }`.
  - Attachments with `data` are served at `/harness/cdn/<attachmentId>/<filename>`, the only
    download origin in harness mode.
- `POST /harness/detach { channelId }` → `{ ok, replies }`.
- `POST /harness/delete-channel { channelId }` → `{ ok }`.
- `POST /harness/expire-cdn { attachmentId }` → `{ ok }`; that CDN URL then answers 404.
- `POST /harness/discord { uploadLimitBytes?, refuseOver?: bytes|null, loseSends?, loseAnswers? }` →
  `{ ok }`: how the fake Discord treats uploads (per-file limit, 40005 above a message total, lost
  connections before or after the message was created).
- `GET /harness/channel/:channelId` → `{ channelId, messages }` in posting order. Each message is
  `{ id, content, author, fromFelicity, replyTo, url, reactions: [{ emoji, me }], attachments: [{ filename, contentType, size, sha256 }] }`.
