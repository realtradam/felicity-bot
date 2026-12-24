import { z } from 'zod';
import { ApiError, Router, intQuery, invalid, parse } from '../http.js';
import { MAX_FILES_PER_POST, MAX_STAGED_BYTES, stagedType } from './files.js';
import type { ApiRequest, Handler, RouteOptions } from '../http.js';
import { BOARD_ID, CLIENT_ID, TEAM_ID } from './refs.js';
import type { BoardService } from './service.js';
import type { BoardStatus } from './store.js';

/** A4: every route here is boards-token only and served only while boards are enabled. */

const name = z.string().trim().min(1).max(100);
const teamName = z.string().trim().min(1).max(200);
const boardName = z.string().trim().min(1).max(200);
const boardId = z.string().regex(BOARD_ID);
const teamId = z.string().regex(TEAM_ID);

export const directorySchema = z
  .object({
    name,
    boards: z
      .array(
        z
          .object({
            teamId,
            teamName,
            boardId,
            boardName,
          })
          .strict(),
      )
      .max(2000),
  })
  .strict();

const statuses: BoardStatus[] = ['pending', 'active', 'detached', 'rejected'];

export const confirmSchema = z
  .object({
    teamName: teamName.optional(),
    boardName: boardName.optional(),
  })
  .strict();

export const rejectLinkSchema = z
  .object({
    reason: z.enum(['board_missing', 'error']),
    detail: z.string().min(1).max(300).optional(),
  })
  .strict()
  .refine((body) => body.reason !== 'error' || Boolean(body.detail), {
    path: ['detail'],
  });

export const minahDetachSchema = z
  .object({
    reason: z.enum(['board_deleted', 'team_deleted', 'minah']),
    detail: z.string().min(1).max(200).optional(),
  })
  .strict();

export const postSchema = z
  .object({
    seq: z.number().int().positive(),
    at: z.string().min(1).max(64),
    author: z
      .object({
        name: z.string().min(1).max(200),
        type: z.enum(['agent', 'user']),
      })
      .strict(),
    kind: z.enum(['standard', 'alert', 'silent']),
    auto: z
      .enum([
        'spawned',
        'turn_done',
        'flag_raised',
        'flag_cleared',
        'error',
        'closed',
      ])
      .nullable(),
    text: z.string().max(20_000),
    skipped: z.number().int().min(0),
    files: z
      .array(
        z
          .object({
            index: z
              .number()
              .int()
              .min(0)
              .max(MAX_FILES_PER_POST - 1),
            name: z.string().min(1).max(200),
            mime: z.string().min(1).max(100),
            size: z.number().int().positive().max(MAX_STAGED_BYTES),
          })
          .strict(),
      )
      .max(MAX_FILES_PER_POST)
      .optional(),
    fileNotes: z.array(z.string().min(1).max(300)).max(20).optional(),
  })
  .strict()
  .refine(
    (body) =>
      new Set((body.files ?? []).map((file) => file.index)).size ===
      (body.files ?? []).length,
    { path: ['files'] },
  )
  .refine(
    (body) =>
      body.text.length > 0 ||
      Boolean(body.files?.length) ||
      Boolean(body.fileNotes?.length),
    { path: ['text'] },
  );

export const ackSchema = z.object({ cursor: z.number().int().min(0) }).strict();

export const resultSchema = z
  .object({
    status: z.enum(['posted', 'rejected']),
    seq: z.number().int().positive().optional(),
    reason: z
      .enum(['link_inactive', 'board_missing', 'invalid', 'error'])
      .optional(),
    detail: z.string().min(1).max(300).optional(),
  })
  .strict()
  .refine((body) => body.status !== 'posted' || body.seq !== undefined, {
    path: ['seq'],
  })
  .refine((body) => body.status !== 'rejected' || body.reason !== undefined, {
    path: ['reason'],
  });

function clientIdParam(request: ApiRequest): string {
  const value = request.params.clientId ?? '';
  if (!CLIENT_ID.test(value))
    throw invalid('clientId is not a valid client id');
  return value;
}

function linkIdParam(request: ApiRequest): string {
  const value = request.params.linkId ?? '';
  if (!/^l_[0-9a-f]{16}$/.test(value)) throw invalid('linkId is not a link id');
  return value;
}

function filenameHeader(request: ApiRequest): string {
  const raw = request.headers?.['x-filename'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  let name: string;
  try {
    name = decodeURIComponent(value ?? '');
  } catch {
    throw invalid('X-Filename must be percent-encoded UTF-8');
  }
  const length = [...name].length;
  if (
    length < 1 ||
    length > 200 ||
    [...name].some((char) => char.charCodeAt(0) < 0x20)
  )
    throw invalid('X-Filename must be 1-200 characters');
  return name;
}

function contentDisposition(name: string): string {
  return `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )}`;
}

function cursorParam(request: ApiRequest): number {
  const raw = request.params.cursor ?? '';
  if (!/^\d{1,15}$/.test(raw)) throw invalid('cursor must be an integer');
  return Number(raw);
}

export interface BoardRouteDependencies {
  boards: BoardService;
}

export function createBoardRoutes(deps: BoardRouteDependencies): Router {
  const { boards } = deps;
  const router = new Router();
  const route = (
    method: string,
    path: string,
    handler: Handler,
    options?: RouteOptions,
  ) => router.add(method, path, handler, options);

  // ---- A4.1 clients and directory ----------------------------------------

  route('PUT', '/v1/boards/clients/:clientId', async (request) => {
    const clientId = clientIdParam(request);
    const body = parse(directorySchema, request.body);
    return {
      status: 200,
      body: {
        client: boards.putDirectory(clientId, body.name, body.boards),
      },
    };
  });

  route('GET', '/v1/boards/clients', async () => ({
    status: 200,
    body: { clients: boards.listClients() },
  }));

  // ---- A4.2 links --------------------------------------------------------

  route('GET', '/v1/boards/links', async ({ query }) => {
    const clientId = query.get('clientId') ?? undefined;
    if (clientId !== undefined && !CLIENT_ID.test(clientId))
      throw invalid('clientId is not a valid client id');
    const raw = query.get('status');
    const requested = raw
      ? raw
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean)
      : ['pending', 'active'];
    for (const value of requested)
      if (!statuses.includes(value as BoardStatus))
        throw invalid(
          'status must be a comma-separated list of pending, active, detached, rejected',
        );
    return {
      status: 200,
      body: {
        links: boards.listLinks({
          ...(clientId ? { clientId } : {}),
          statuses: requested as BoardStatus[],
        }),
      },
    };
  });

  route('GET', '/v1/boards/links/:linkId', async (request) => ({
    status: 200,
    body: { link: boards.link(linkIdParam(request)) },
  }));

  route('POST', '/v1/boards/links/:linkId/confirm', async (request) => {
    const body = parse(confirmSchema, request.body);
    const link = await boards.confirm(linkIdParam(request), body);
    return { status: 200, body: { link } };
  });

  route('POST', '/v1/boards/links/:linkId/reject', async (request) => {
    const body = parse(rejectLinkSchema, request.body);
    const result = await boards.reject(linkIdParam(request), body);
    return { status: 200, body: result };
  });

  route('POST', '/v1/boards/links/:linkId/detach', async (request) => {
    const body = parse(minahDetachSchema, request.body);
    const link = await boards.minahDetach(linkIdParam(request), body);
    return { status: 200, body: { link } };
  });

  route('POST', '/v1/boards/links/:linkId/posts', async (request) => {
    const body = parse(postSchema, request.body);
    const result = await boards.mirrorPost(linkIdParam(request), body);
    return { status: result.replayed ? 200 : 201, body: result };
  });

  // IMG-A: stage one image or video for a post (raw body, streamed to disk; the limit is
  // what Discord takes in the server of the link).
  route(
    'PUT',
    '/v1/boards/links/:linkId/posts/:seq/files/:index',
    async (request) => {
      const linkId = linkIdParam(request);
      const seqRaw = request.params.seq ?? '';
      if (!/^[1-9]\d{0,14}$/.test(seqRaw))
        throw invalid('seq must be a positive integer');
      const indexRaw = request.params.index ?? '';
      if (!/^\d$/.test(indexRaw)) throw invalid('index must be 0-9');
      const header = request.headers?.['content-type'];
      const mime = stagedType(Array.isArray(header) ? header[0] : header);
      if (!mime)
        throw new ApiError(400, 'invalid_request', 'unsupported file type');
      const name = filenameHeader(request);
      const length = request.headers?.['content-length'];
      const stream = request.stream;
      if (!stream || !length || !/^\d{1,15}$/.test(length))
        throw new ApiError(
          411,
          'invalid_request',
          'Content-Length is required',
        );
      const result = await boards.stageFile(
        linkId,
        Number(seqRaw),
        Number(indexRaw),
        { mime, name, size: Number(length), stream },
      );
      return { status: 'replayed' in result ? 200 : 201, body: result };
    },
    { streamBody: true },
  );

  // ---- A4.3 event feed ----------------------------------------------------

  route('GET', '/v1/boards/clients/:clientId/events', async (request) => {
    const clientId = clientIdParam(request);
    const { query } = request;
    const afterRaw = query.get('after');
    let after: number | undefined;
    if (afterRaw !== null && afterRaw !== '') {
      if (!/^\d{1,15}$/.test(afterRaw))
        throw invalid('after must be an integer');
      after = Number(afterRaw);
    }
    const wait = intQuery(query, 'wait', 0, 0, 25);
    const limit = intQuery(query, 'limit', 50, 1, 100);
    return {
      status: 200,
      body: await boards.pollEvents(clientId, {
        ...(after === undefined ? {} : { after }),
        waitMs: wait * 1000,
        limit,
        signal: request.signal,
      }),
    };
  });

  route('POST', '/v1/boards/clients/:clientId/events/ack', async (request) => {
    const clientId = clientIdParam(request);
    const body = parse(ackSchema, request.body);
    return {
      status: 200,
      body: { ackedCursor: await boards.ackEvents(clientId, body.cursor) },
    };
  });

  route(
    'POST',
    '/v1/boards/clients/:clientId/events/:cursor/result',
    async (request) => {
      const clientId = clientIdParam(request);
      const cursor = cursorParam(request);
      const body = parse(resultSchema, request.body);
      const result = await boards.eventResult(clientId, cursor, body);
      return { status: 200, body: { result } };
    },
  );

  // IMG-A: a stored inbound image (raw bytes).
  route(
    'GET',
    '/v1/boards/clients/:clientId/events/:cursor/attachments/:attachmentId',
    async (request) => {
      const clientId = clientIdParam(request);
      const cursor = cursorParam(request);
      const attachmentId = request.params.attachmentId ?? '';
      if (!/^\d{1,20}$/.test(attachmentId))
        throw invalid('attachmentId must be a Discord ID');
      const file = await boards.inboundAttachment(
        clientId,
        cursor,
        attachmentId,
      );
      return {
        status: 200,
        raw: file.data,
        headers: {
          'content-type': file.mime,
          'content-disposition': contentDisposition(file.name),
        },
      };
    },
  );

  return router;
}
