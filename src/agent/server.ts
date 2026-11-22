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
  tokenSha256: Buffer;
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

export function createAgentServer(options: AgentServerOptions): Server {
  const { router, tokenSha256, logger, signal } = options;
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
      // Authenticate before reading the body or touching Discord.
      if (!bearerMatches(request.headers.authorization, tokenSha256)) {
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
      const url = new URL(request.url ?? '/', 'http://agent.invalid');
      const match = router.match(method, url.pathname);
      if (!match) {
        request.resume();
        throw new ApiError(404, 'not_found', 'Unknown endpoint');
      }
      if (match === 'method_not_allowed') {
        request.resume();
        throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
      }
      route = url.pathname;
      const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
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
