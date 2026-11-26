import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Logger } from 'pino';
import { errorDetails } from '../logger.js';
import { bearerMatches } from './auth.js';
import { ApiError } from './http.js';
import type { ApiResponse, Router } from './http.js';

export const MAX_BODY_BYTES = 64 * 1024;

export interface AgentServerOptions {
  router: Router;
  /** Minah board routes (docs/agent-api.md §8): boards token only, when enabled. */
  boardsRouter?: Router;
  tokenSha256: Buffer;
  /** Boards token digest; absent while the board feature is off. */
  boardsTokenSha256?: Buffer;
  logger: Pick<Logger, 'debug' | 'warn' | 'error'>;
  /** Aborted on shutdown: ends long-polls and in-flight handlers. */
  signal: AbortSignal;
}

function send(response: ServerResponse, result: ApiResponse) {
  if (response.headersSent || response.destroyed) return;
  const headers: Record<string, string> = {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...result.headers,
  };
  if (result.raw) {
    response
      .writeHead(result.status, {
        ...headers,
        'content-length': result.raw.length,
      })
      .end(result.raw);
    return;
  }
  if (result.body === undefined) {
    response.writeHead(result.status, headers).end();
    return;
  }
  const body = JSON.stringify(result.body);
  response
    .writeHead(result.status, {
      ...headers,
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    })
    .end(body);
}

function errorResponse(error: ApiError): ApiResponse {
  return {
    status: error.status,
    body: {
      error: { code: error.code, message: error.message },
      ...error.extra,
    },
    ...(error.headers ? { headers: error.headers } : {}),
  };
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const declared = Number(request.headers['content-length'] ?? 0);
  if (declared > MAX_BODY_BYTES)
    throw new ApiError(413, 'payload_too_large', 'Request body over 64 KiB');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES)
      throw new ApiError(413, 'payload_too_large', 'Request body over 64 KiB');
    chunks.push(buffer);
  }
  if (!size) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new ApiError(400, 'invalid_request', 'Body must be valid JSON');
  }
}

function tooLarge(limit: number): ApiError {
  return new ApiError(
    413,
    'payload_too_large',
    `Request body over ${limit >= 1024 * 1024 ? `${limit / 1024 / 1024} MiB` : `${limit / 1024} KiB`}`,
  );
}

/** Raw body of a route with its own limit (board image staging, 8 MiB). */
async function readRawBody(
  request: IncomingMessage,
  limit: number,
): Promise<Buffer> {
  const declared = Number(request.headers['content-length'] ?? 0);
  if (declared > limit) throw tooLarge(limit);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) throw tooLarge(limit);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export function createAgentServer(options: AgentServerOptions): Server {
  const {
    router,
    boardsRouter,
    tokenSha256,
    boardsTokenSha256,
    logger,
    signal,
  } = options;
  const server = createServer((request, response) => {
    const started = Date.now();
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    response.once('close', () => {
      signal.removeEventListener('abort', abort);
      if (!response.writableFinished) controller.abort();
    });
    const method = request.method ?? 'GET';
    let route = 'unmatched';
    void (async (): Promise<ApiResponse> => {
      // Authenticate before reading the body or touching Discord. Two scopes: board routes
      // accept only the boards token, /v1/health accepts either, everything else only the
      // agent token. Both digests are always compared, in constant time.
      const url = new URL(request.url ?? '/', 'http://agent.invalid');
      const isHealth = url.pathname === '/v1/health';
      const isBoards =
        url.pathname === '/v1/boards' || url.pathname.startsWith('/v1/boards/');
      const agentToken = bearerMatches(
        request.headers.authorization,
        tokenSha256,
      );
      const boardsToken =
        boardsTokenSha256 !== undefined &&
        bearerMatches(request.headers.authorization, boardsTokenSha256);
      // With boards off, board paths authenticate like any other route (agent token) and
      // then answer 404 not_found; the boards token is unknown then (401).
      const authorized = isHealth
        ? agentToken || boardsToken
        : isBoards && boardsTokenSha256 !== undefined
          ? boardsToken
          : agentToken;
      if (!authorized) {
        request.resume();
        return {
          status: 401,
          body: {
            error: {
              code: 'unauthorized',
              message: 'Missing or invalid token',
            },
          },
          headers: { 'www-authenticate': 'Bearer' },
        };
      }
      // Board paths are served only by the board router (absent while boards are off).
      const match = isBoards
        ? boardsRouter?.match(method, url.pathname)
        : router.match(method, url.pathname);
      if (!match) {
        request.resume();
        throw new ApiError(404, 'not_found', 'Unknown endpoint');
      }
      if (match === 'method_not_allowed') {
        request.resume();
        throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
      }
      route = url.pathname;
      const rawLimit = match.options.rawBodyLimit;
      let rawBody: Buffer | undefined;
      let body: unknown;
      if (rawLimit !== undefined)
        rawBody = await readRawBody(request, rawLimit);
      else
        body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
          ? await readBody(request)
          : (request.resume(), undefined);
      if (signal.aborted)
        throw new ApiError(503, 'discord_unavailable', 'Felicity is stopping');
      return match.handler({
        method,
        path: url.pathname,
        params: match.params,
        query: url.searchParams,
        body,
        signal: controller.signal,
        headers: request.headers,
        ...(rawBody ? { rawBody } : {}),
      });
    })()
      .catch((error: unknown) => {
        if (error instanceof ApiError) return errorResponse(error);
        logger.error(errorDetails(error), 'Agent API request failed');
        return errorResponse(
          new ApiError(500, 'internal', 'Internal error; see Felicity logs'),
        );
      })
      .then((result) => {
        send(response, result);
        // Paths only: never headers, query values or bodies.
        logger.debug(
          {
            method,
            route,
            status: result.status,
            durationMs: Date.now() - started,
          },
          'Agent API request',
        );
      });
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 50;
  server.maxConnections = 64;
  return server;
}

export function listen(server: Server, port: number, host: string) {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

export function closeServer(server: Server) {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}
