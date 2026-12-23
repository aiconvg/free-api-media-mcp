import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { logger } from './logger.js';
import { buildServer } from './server.js';
import { createContext, SERVER_NAME } from './context.js';

export async function runStdio() {
  const ctx = createContext({ transport: 'stdio' });
  const server = buildServer(ctx);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info('stdio.started', { server: SERVER_NAME, tools: 9, artifact_dir: ctx.store.dir });
}
