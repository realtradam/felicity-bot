import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const valid = {
  DISCORD_TOKEN: 'a-secret-for-tests-only',
  DISCORD_CLIENT_ID: '123456789012345678',
};

describe('configuration', () => {
  it('requires credentials', () => {
    expect(() => loadConfig({})).toThrow('DISCORD_TOKEN');
  });
  it('provides defaults', () => {
    expect(loadConfig(valid).logLevel).toBe('info');
    expect(loadConfig(valid).dataDir).toMatch(/data$/);
  });
  it('never includes secrets in validation errors', () => {
    expect(() =>
      loadConfig({ ...valid, DISCORD_CLIENT_ID: 'invalid' }),
    ).toThrow('Missing or invalid configuration: DISCORD_CLIENT_ID');
  });
});

it('defaults to a bounded preview cache and rejects invalid sizes', () => {
  expect(loadConfig(valid).previewCacheSize).toBe(100);
  expect(
    loadConfig({ ...valid, PREVIEW_CACHE_SIZE: '20' }).previewCacheSize,
  ).toBe(20);
  for (const size of ['0', '9', '2001', '1.5', 'invalid']) {
    expect(() => loadConfig({ ...valid, PREVIEW_CACHE_SIZE: size })).toThrow(
      'PREVIEW_CACHE_SIZE',
    );
  }
});

it('enables optional notifications only with an existing key and supports explicit disabling', () => {
  expect(loadConfig(valid).openaiReset.enabled).toBe(false);
  expect(
    loadConfig({ ...valid, VERCEL_TOKEN: 'legacy-test-key' }).openaiReset,
  ).toEqual({ enabled: true, apiKey: 'legacy-test-key' });
  expect(
    loadConfig({
      ...valid,
      AI_GATEWAY_API_KEY: 'preferred-test-key',
      VERCEL_TOKEN: 'legacy-test-key',
    }).openaiReset.apiKey,
  ).toBe('preferred-test-key');
  expect(
    loadConfig({ ...valid, AI_GATEWAY_API_KEY: ' ', VERCEL_TOKEN: '' })
      .openaiReset.enabled,
  ).toBe(false);
  expect(
    loadConfig({
      ...valid,
      VERCEL_TOKEN: 'legacy-test-key',
      OPENAI_RESET_ENABLED: 'false',
    }).openaiReset.enabled,
  ).toBe(false);
  expect(() =>
    loadConfig({
      ...valid,
      OPENAI_RESET_ENABLED: 'yes',
      AI_GATEWAY_API_KEY: 'never-print-gateway-key',
    }),
  ).toThrow('Missing or invalid configuration: OPENAI_RESET_ENABLED');
});

it('enables Logfare chat only with a key, supports disabling, and never exposes keys in validation errors', () => {
  expect(loadConfig(valid).ai).toBeUndefined();
  expect(loadConfig({ ...valid, LOGFARE_API_KEY: 'test-key' }).ai).toEqual({
    apiKey: 'test-key',
    searchApiKey: undefined,
  });
  expect(loadConfig({ ...valid, LOGFARE_API_KEY: '  ' }).ai).toBeUndefined();
  expect(
    loadConfig({
      ...valid,
      LOGFARE_API_KEY: 'test-key',
      AI_CHAT_ENABLED: 'false',
    }).ai,
  ).toBeUndefined();
  expect(() =>
    loadConfig({
      ...valid,
      LOGFARE_API_KEY: 'never-print-me',
      AI_CHAT_ENABLED: 'yes',
    }),
  ).toThrow('Missing or invalid configuration: AI_CHAT_ENABLED');
});

it('uses the Umans key only for optional Exa search, never as the chat credential', () => {
  expect(
    loadConfig({ ...valid, UMANS_API_KEY: 'search-test-key' }).ai,
  ).toBeUndefined();
  expect(
    loadConfig({
      ...valid,
      LOGFARE_API_KEY: 'chat-test-key',
      UMANS_API_KEY: 'search-test-key',
    }).ai,
  ).toEqual({ apiKey: 'chat-test-key', searchApiKey: 'search-test-key' });
  expect(
    loadConfig({
      ...valid,
      LOGFARE_API_KEY: 'chat-test-key',
      UMANS_API_KEY: '  ',
    }).ai?.searchApiKey,
  ).toBeUndefined();
});

it('keeps the agent API off unless enabled with a valid token hash', () => {
  const hash = 'ab'.repeat(32);
  expect(loadConfig(valid).agentApi).toBeUndefined();
  expect(loadConfig(valid).agentApiProblem).toBeUndefined();
  expect(
    loadConfig({ ...valid, AGENT_API_TOKEN_SHA256: hash }).agentApi,
  ).toBeUndefined();
  const missing = loadConfig({ ...valid, AGENT_API_ENABLED: 'true' });
  expect(missing.agentApi).toBeUndefined();
  expect(missing.agentApiProblem).toMatch(/AGENT_API_TOKEN_SHA256/);
  const malformed = loadConfig({
    ...valid,
    AGENT_API_ENABLED: 'true',
    AGENT_API_TOKEN_SHA256: 'not-a-hash',
  });
  expect(malformed.agentApi).toBeUndefined();
  expect(malformed.agentApiProblem).not.toContain('not-a-hash');
  const enabled = loadConfig({
    ...valid,
    AGENT_API_ENABLED: 'true',
    AGENT_API_TOKEN_SHA256: hash.toUpperCase(),
  }).agentApi;
  expect(enabled).toMatchObject({ host: '0.0.0.0', port: 27431 });
  expect(enabled?.tokenSha256.toString('hex')).toBe(hash);
  expect(() => loadConfig({ ...valid, AGENT_API_PORT: '70000' })).toThrow(
    'AGENT_API_PORT',
  );
});

it('turns Minah boards on only with the agent API and a valid boards hash (FA-1)', () => {
  const hash = 'ab'.repeat(32);
  const boards = 'cd'.repeat(32);
  const base = {
    ...valid,
    AGENT_API_ENABLED: 'true',
    AGENT_API_TOKEN_SHA256: hash,
  };
  const off = loadConfig(base);
  expect(off.agentApi?.boardsTokenSha256).toBeUndefined();
  expect(off.boardsProblem).toBe(
    'Minah boards disabled: MINAH_BOARDS_TOKEN_SHA256 is missing or not 64 hex characters.',
  );
  const bad = loadConfig({ ...base, MINAH_BOARDS_TOKEN_SHA256: 'nope' });
  expect(bad.agentApi?.boardsTokenSha256).toBeUndefined();
  expect(bad.boardsProblem).toMatch(/MINAH_BOARDS_TOKEN_SHA256/);
  const on = loadConfig({ ...base, MINAH_BOARDS_TOKEN_SHA256: boards });
  // startAgent receives `config.agentApi`, so the hash must travel inside it.
  expect(on.agentApi?.boardsTokenSha256?.toString('hex')).toBe(boards);
  expect(on.boardsProblem).toBeUndefined();
  const agentOff = loadConfig({
    ...valid,
    MINAH_BOARDS_TOKEN_SHA256: boards,
  });
  expect(agentOff.agentApi).toBeUndefined();
  expect(agentOff.boardsProblem).toBeUndefined();
});
