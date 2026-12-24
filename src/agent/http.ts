import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { z } from 'zod';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ApiRequest {
  method: string;
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  signal: AbortSignal;
  /** Request headers (only set by the server; tests may omit them). */
  headers?: IncomingHttpHeaders;
  /** The unread body of routes registered with `streamBody`. */
  stream?: IncomingMessage;
}

export interface ApiResponse {
  status: number;
  body?: unknown;
  /** Raw bytes instead of JSON (`headers` must then carry the content type). */
  raw?: Buffer;
  headers?: Record<string, string>;
}

export interface RouteOptions {
  /** Hand the unread body to the handler (board file staging) instead of parsing JSON. */
  streamBody?: boolean;
}

export type Handler = (request: ApiRequest) => Promise<ApiResponse>;

interface Route {
  method: string;
  segments: string[];
  handler: Handler;
  options: RouteOptions;
}

export type RouteMatch =
  | {
      handler: Handler;
      params: Record<string, string>;
      options: RouteOptions;
    }
  | 'method_not_allowed'
  | undefined;

/** Minimal segment router: `/v1/channels/:channelId` style patterns, no wildcards. */
export class Router {
  private readonly routes: Route[] = [];

  add(
    method: string,
    pattern: string,
    handler: Handler,
    options: RouteOptions = {},
  ): this {
    this.routes.push({
      method: method.toUpperCase(),
      segments: pattern.split('/').filter(Boolean),
      handler,
      options,
    });
    return this;
  }

  match(method: string, path: string): RouteMatch {
    const parts = path.split('/').filter(Boolean);
    let pathMatched = false;
    for (const route of this.routes) {
      if (route.segments.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let index = 0; index < parts.length; index++) {
        const segment = route.segments[index]!;
        const part = parts[index]!;
        if (segment.startsWith(':')) {
          try {
            params[segment.slice(1)] = decodeURIComponent(part);
          } catch {
            ok = false;
            break;
          }
        } else if (segment !== part) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      pathMatched = true;
      if (route.method === method.toUpperCase())
        return { handler: route.handler, params, options: route.options };
    }
    return pathMatched ? 'method_not_allowed' : undefined;
  }
}

export function invalid(message: string): ApiError {
  return new ApiError(400, 'invalid_request', message);
}

export function notFound(message: string): ApiError {
  return new ApiError(404, 'not_found', message);
}

/** Validate with Zod, reporting field paths but never echoing values. */
export function parse<T extends z.ZodType>(
  schema: T,
  value: unknown,
  where = 'body',
): z.infer<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const fields = [
    ...new Set(
      result.error.issues.map((issue) =>
        issue.path.length ? issue.path.join('.') : where,
      ),
    ),
  ];
  throw invalid(`Invalid ${where}: ${fields.join(', ')}`);
}

export const snowflake = /^\d{17,20}$/;

export function requireSnowflake(value: string | undefined, name: string) {
  if (!value || !snowflake.test(value))
    throw invalid(`${name} must be a Discord ID`);
  return value;
}

/** Optional integer query parameter within bounds. */
export function intQuery(
  query: URLSearchParams,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = query.get(name);
  if (raw === null || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw invalid(`${name} must be an integer`);
  const value = Number(raw);
  if (value < min || value > max)
    throw invalid(`${name} must be between ${min} and ${max}`);
  return value;
}
