// Streamable HTTP 传输：POST /mcp + /healthz + /version + GET /artifacts/:id/:filename（签名下载，TTL）。
// 令牌从请求头 X-Free-Api-Token 或 Authorization: Bearer <jwt> 读取；不落日志、不落盘。
import express from 'express';
import fs from 'node:fs';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { logger } from './logger.js';
import { buildServer, PKG_VERSION, TOOL_COUNT, SERVER_NAME } from './server.js';
import { createContext } from './context.js';
import { createArtifactStore } from './lib/artifacts.js';
import { ToolError } from './lib/errors.js';

const PORT = Number(process.env.MCP_HTTP_PORT || 8425);
const HOST = process.env.MCP_HTTP_HOST || '127.0.0.1';
const ALLOWED_ORIGINS = (process.env.MCP_ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

function originAllowed(origin) {
  if (ALLOWED_ORIGINS.length === 0) return true;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  let u;
  try { u = new URL(origin); } catch { return false; }
  const host = u.hostname.toLowerCase();
  const proto = u.protocol.slice(0, -1).toLowerCase();
  return ALLOWED_ORIGINS.some((pattern) => {
    const m = /^(https?):\/\/\*\.([^/]+)$/i.exec(pattern);
    if (!m || m[1].toLowerCase() !== proto) return false;
    const suffix = m[2].toLowerCase();
    return host === suffix || host.endsWith('.' + suffix);
  });
}

function extractToken(req) {
  const explicit = String(req.get('x-free-api-token') || '').trim();
  if (explicit) return explicit;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(String(req.get('authorization') || ''));
  return m ? m[1] : '';
}

function requestBaseUrl(req) {
  if (process.env.MCP_PUBLIC_BASE_URL) return process.env.MCP_PUBLIC_BASE_URL.replace(/\/+$/, '');
  const proto = String(req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
  return `${proto}://${req.get('host')}`;
}

export function buildHttpApp(opts = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: process.env.MCP_JSON_LIMIT || '32mb' }));
  const ttlSec = Number(process.env.MCP_ARTIFACT_TTL_SEC) || 3600;
  const sharedStore = opts.artifactStore || createArtifactStore({
    namespace: SERVER_NAME,
    dir: process.env.MCP_ARTIFACT_DIR || undefined,
    ttlMs: Math.max(1, ttlSec) * 1000,
    inlineMaxBytes: Number(process.env.MCP_INLINE_MAX_BYTES || 0),
    exposeFilePath: false,
  });

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, name: SERVER_NAME, version: PKG_VERSION, transport: 'http', tools: TOOL_COUNT });
  });
  app.get('/version', (_req, res) => {
    res.json({ name: SERVER_NAME, version: PKG_VERSION, transport: 'http', tools: TOOL_COUNT });
  });

  app.get('/artifacts/:id/:filename', (req, res) => {
    try {
      const rec = sharedStore.download(req.params.id, req.query.exp, req.query.sig);
      res.setHeader('Content-Type', rec.mime);
      res.setHeader('Content-Length', String(rec.bytes));
      res.setHeader('Cache-Control', 'private, max-age=60');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(rec.filename)}`);
      fs.createReadStream(rec.filePath).on('error', () => {
        if (!res.headersSent) res.status(404).json({ error: 'artifact unavailable' });
        else res.end();
      }).pipe(res);
    } catch (e) {
      const status = e instanceof ToolError && e.code === 'AUTH_INVALID' ? 403 : 404;
      res.status(status).json({ error: e?.message || 'artifact not found' });
    }
  });

  app.use('/mcp', (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && ALLOWED_ORIGINS.length > 0 && !originAllowed(origin)) {
      return res.status(403).json({ error: 'origin not allowed' });
    }
    next();
  });

  app.post('/mcp', async (req, res) => {
    const ctx = createContext({
      transport: 'http',
      token: extractToken(req),
      clientIp: req.ip,
      publicBaseUrl: requestBaseUrl(req),
      artifactStore: sharedStore,
    });
    const server = buildServer(ctx);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => transport.close());
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      logger.error('http.request_error', { err: String(e?.name || e) });
      if (!res.headersSent) res.status(500).json({ error: 'internal error' });
    }
  });

  app.all('/mcp', (_req, res) => {
    res.set('Allow', 'POST').status(405)
      .json({ error: 'Method Not Allowed: /mcp 仅支持 POST（Streamable HTTP，JSON 响应）' });
  });
  app.all('/sse', (_req, res) => {
    res.status(404).json({ error: 'Not Found: 本服务不提供 SSE/事件流；请用 POST /mcp（Streamable HTTP）' });
  });

  app.use((err, _req, res, next) => {
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'request body too large' });
    if (err instanceof SyntaxError && err.status === 400) return res.status(400).json({ error: 'invalid JSON body' });
    next(err);
  });
  app.locals.artifactStore = sharedStore;
  return app;
}

export async function runHttp() {
  const app = buildHttpApp();
  await new Promise((resolve, reject) => {
    const srv = app.listen(PORT, HOST, () => {
      logger.info('http.started', { host: HOST, port: PORT, version: PKG_VERSION, tools: TOOL_COUNT });
      resolve();
    });
    srv.on('error', reject);
  });
}
