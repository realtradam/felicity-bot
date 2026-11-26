import { join } from 'node:path';
import type { Server } from 'node:http';
import type { Client } from 'discord.js';
import type { Logger } from 'pino';
import { errorDetails } from '../logger.js';
import { BoardFiles } from './boards/files.js';
import { createBoardRoutes } from './boards/routes.js';
import { BoardService } from './boards/service.js';
import { BoardStore } from './boards/store.js';
import { ChatService } from './chats.js';
import { DiscordAdapter } from './discord.js';
import { Pacer } from './pacer.js';
import { createRoutes } from './routes.js';
import { closeServer, createAgentServer, listen } from './server.js';
import { AgentStore } from './store.js';
import { TypingLeases } from './typing.js';

export interface AgentConfig {
  host: string;
  port: number;
  tokenSha256: Buffer;
  /** Minah boards (docs/agent-api.md §8): absent while the feature is off. */
  boardsTokenSha256?: Buffer;
}

export interface Agent {
  chats: ChatService;
  boards?: BoardService;
  close(): Promise<void>;
}

/**
 * Open `agent.sqlite`, build the chat and (when enabled) board services and start the
 * tailnet-only REST listener. A listen failure (e.g. port in use) is logged and leaves the
 * Discord commands working without the API.
 */
export async function startAgent(options: {
  config: AgentConfig;
  client: Client;
  dataDir: string;
  logger: Logger;
  signal: AbortSignal;
}): Promise<Agent> {
  const { config, client, logger, signal } = options;
  const store = new AgentStore(join(options.dataDir, 'agent.sqlite'));
  store.prune(Date.now());
  const discord = new DiscordAdapter(client);
  const pacer = new Pacer();
  const typing = new TypingLeases((channelId) =>
    pacer.run(channelId, () => discord.typing(channelId), 'typing'),
  );
  const chats = new ChatService({
    store,
    discord,
    pacer,
    typing,
    logger: { warn: (details, message) => logger.warn(details, message) },
  });
  let boards: BoardService | undefined;
  let boardsFailed = false;
  if (config.boardsTokenSha256) {
    // FB-3: a board setup failure must not take the Dispatch API down with it.
    let starting: BoardService | undefined;
    try {
      const boardStore = new BoardStore(store.handle);
      starting = new BoardService({
        store: boardStore,
        discord,
        pacer,
        files: new BoardFiles(join(options.dataDir, 'board-files'), boardStore),
        logger: { warn: (details, message) => logger.warn(details, message) },
      });
      await starting.start();
      boards = starting;
    } catch (error) {
      starting?.stop();
      boardsFailed = true;
      logger.warn(
        errorDetails(error),
        'Minah boards failed to start; continuing with boards disabled',
      );
    }
  }
  const router = createRoutes({
    discord,
    chats,
    store,
    pacer,
    typing,
    ...(boards ? { boards } : {}),
    boardsFailed,
  });
  const boardsRouter = boards ? createBoardRoutes({ boards }) : undefined;
  let server: Server | undefined = createAgentServer({
    router,
    ...(boardsRouter ? { boardsRouter } : {}),
    tokenSha256: config.tokenSha256,
    ...(boards && config.boardsTokenSha256
      ? { boardsTokenSha256: config.boardsTokenSha256 }
      : {}),
    logger,
    signal,
  });
  try {
    await listen(server, config.port, config.host);
    logger.info({ port: config.port }, 'Agent API listening');
  } catch (error) {
    logger.error(errorDetails(error), 'Agent API failed to listen');
    server = undefined;
  }
  return {
    chats,
    ...(boards ? { boards } : {}),
    async close() {
      boards?.stop();
      typing.close();
      pacer.close();
      if (server) await closeServer(server);
      store.close();
    },
  };
}
