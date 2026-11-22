import { join } from 'node:path';
import type { Server } from 'node:http';
import type { Client } from 'discord.js';
import type { Logger } from 'pino';
import { errorDetails } from '../logger.js';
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
}

export interface Agent {
  chats: ChatService;
  close(): Promise<void>;
}

/**
 * Open `agent.sqlite`, build the chat service and start the tailnet-only REST listener. A listen
 * failure (e.g. port in use) is logged and leaves the chat commands working without the API.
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
  const router = createRoutes({ discord, chats, store, pacer, typing });
  let server: Server | undefined = createAgentServer({
    router,
    tokenSha256: config.tokenSha256,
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
    async close() {
      typing.close();
      pacer.close();
      if (server) await closeServer(server);
      store.close();
    },
  };
}
