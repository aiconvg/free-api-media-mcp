// MCP 协议层：工具注册表、schema 校验、统一错误与注解。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { logger } from './logger.js';
import { TOOLS, TOOL_COUNT } from './tools/index.js';
import { ToolError } from './lib/errors.js';
import { SERVER_NAME, createContext } from './context.js';

export { TOOLS, TOOL_COUNT, SERVER_NAME };

export const PKG_VERSION = JSON.parse(
  readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
).version;

function toolError(code, message) {
  return { isError: true, content: [{ type: 'text', text: `[${code}] ${message}` }] };
}

export function buildServer(context = undefined) {
  const ctx = context || createContext({ transport: 'stdio' });
  const server = new Server({ name: SERVER_NAME, version: PKG_VERSION }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
      ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
      annotations: t.annotations,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params?.name;
    const args = req.params?.arguments || {};
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) return toolError('INVALID_PARAM', `未知工具: ${name}`);
    const parsed = tool.zodSchema.safeParse(args);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ');
      return toolError('INVALID_PARAM', `入参校验失败: ${issues}`);
    }
    const started = Date.now();
    try {
      const result = await tool.handler(parsed.data, ctx);
      logger.info('tool.call', { tool: name, ms: Date.now() - started, ok: true });
      const out = { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      if (tool.outputSchema && result && typeof result === 'object') out.structuredContent = result;
      return out;
    } catch (err) {
      const code = err instanceof ToolError ? err.code : 'INTERNAL_ERROR';
      const message = err instanceof ToolError ? err.message : '内部错误，请稍后重试';
      logger.warn('tool.call', {
        tool: name,
        ms: Date.now() - started,
        ok: false,
        code,
        error: err instanceof ToolError ? err.message : String(err?.name || err),
      });
      return toolError(code, message);
    }
  });

  return server;
}
