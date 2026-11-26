import { resolve } from 'node:path';
import { z } from 'zod';
import { parseTokenHash } from './agent/auth.js';

const snowflake = z.string().regex(/^\d{17,20}$/);
const schema = z.object({
  DISCORD_TOKEN: z.string().trim().min(1),
  DISCORD_CLIENT_ID: snowflake,
  UMANS_API_KEY: z.string().trim().optional(),
  LOGFARE_API_KEY: z.string().trim().optional(),
  AI_CHAT_ENABLED: z.enum(['true', 'false']).default('true'),
  OPENAI_RESET_ENABLED: z.enum(['true', 'false']).default('true'),
  AI_GATEWAY_API_KEY: z.string().trim().optional(),
  VERCEL_TOKEN: z.string().trim().optional(),
  AGENT_API_ENABLED: z.enum(['true', 'false']).default('false'),
  AGENT_API_TOKEN_SHA256: z.string().trim().optional(),
  MINAH_BOARDS_TOKEN_SHA256: z.string().trim().optional(),
  AGENT_API_HOST: z.string().trim().min(1).default('0.0.0.0'),
  AGENT_API_PORT: z.coerce.number().int().min(1).max(65535).default(27431),
  PREVIEW_CACHE_SIZE: z.coerce.number().int().min(10).max(2000).default(100),
  DATA_DIR: z.string().min(1).default('./data'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
});

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const result = schema.safeParse(env);
  if (!result.success) {
    // Never print Zod's input: it can contain the Discord token.
    const keys = [
      ...new Set(result.error.issues.map((issue) => issue.path.join('.'))),
    ];
    throw new Error(`Missing or invalid configuration: ${keys.join(', ')}`);
  }
  const tokenSha256 = parseTokenHash(result.data.AGENT_API_TOKEN_SHA256);
  const boardsTokenSha256 = parseTokenHash(
    result.data.MINAH_BOARDS_TOKEN_SHA256,
  );
  const agentEnabled = result.data.AGENT_API_ENABLED === 'true';
  const gatewayKey = result.data.AI_GATEWAY_API_KEY || result.data.VERCEL_TOKEN;
  return {
    ai:
      result.data.AI_CHAT_ENABLED === 'true' && result.data.LOGFARE_API_KEY
        ? {
            apiKey: result.data.LOGFARE_API_KEY,
            searchApiKey: result.data.UMANS_API_KEY || undefined,
          }
        : undefined,
    openaiReset: {
      enabled:
        result.data.OPENAI_RESET_ENABLED === 'true' && Boolean(gatewayKey),
      apiKey: gatewayKey,
    },
    // Off by default (pushes to main auto-deploy). Needs both the flag and a valid hash.
    agentApi:
      agentEnabled && tokenSha256
        ? {
            host: result.data.AGENT_API_HOST,
            port: result.data.AGENT_API_PORT,
            tokenSha256,
            // Minah message boards (docs/agent-api.md §8): same listener, separate token.
            ...(boardsTokenSha256 ? { boardsTokenSha256 } : {}),
          }
        : undefined,
    agentApiProblem:
      agentEnabled && !tokenSha256
        ? 'AGENT_API_ENABLED=true but AGENT_API_TOKEN_SHA256 is missing or not 64 hex characters; the agent API stays off'
        : undefined,
    boardsProblem:
      agentEnabled && tokenSha256 && !boardsTokenSha256
        ? 'Minah boards disabled: MINAH_BOARDS_TOKEN_SHA256 is missing or not 64 hex characters.'
        : undefined,
    previewCacheSize: result.data.PREVIEW_CACHE_SIZE,
    token: result.data.DISCORD_TOKEN,
    clientId: result.data.DISCORD_CLIENT_ID,
    dataDir: resolve(result.data.DATA_DIR),
    logLevel: result.data.LOG_LEVEL,
  };
}

export type Config = ReturnType<typeof loadConfig>;
