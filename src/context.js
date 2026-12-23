import { createApiClient } from './lib/httpClient.js';
import { createArtifactStore } from './lib/artifacts.js';
import { resolveFileInput } from './lib/fileInput.js';

function boolEnv(v, def = false) {
  if (v === undefined || v === null || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(String(v).trim().toLowerCase());
}

function numEnv(v, def) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

export const SERVER_NAME = 'free-api-media';

export function createContext(opts = {}) {
  const env = opts.env || process.env;
  const transport = opts.transport || 'stdio';
  const baseUrl = opts.baseUrl || env.FREE_API_BASE_URL || 'https://www.free-api.aiconvg.xin';
  const token = opts.token !== undefined ? opts.token : (env.FREE_API_TOKEN || '');
  const allowGuest = opts.allowGuest !== undefined ? opts.allowGuest : boolEnv(env.MCP_ALLOW_GUEST, false);
  const publicBaseUrl = opts.publicBaseUrl || env.MCP_PUBLIC_BASE_URL || '';
  const api = createApiClient({
    baseUrl,
    token,
    allowGuest,
    clientIp: opts.clientIp,
    fetchImpl: opts.fetchImpl,
    timeoutMs: opts.timeoutMs,
    preflightCacheMs: opts.preflightCacheMs,
  });
  const ttlSec = numEnv(env.MCP_ARTIFACT_TTL_SEC, 3600);
  const explicitInline = env.MCP_INLINE_MAX_BYTES !== undefined && env.MCP_INLINE_MAX_BYTES !== ''
    ? numEnv(env.MCP_INLINE_MAX_BYTES, 0)
    : (transport === 'http' ? 0 : 262144);
  const store = opts.artifactStore || createArtifactStore({
    namespace: SERVER_NAME,
    dir: env.MCP_ARTIFACT_DIR || opts.artifactDir || undefined,
    ttlMs: Math.max(1, ttlSec) * 1000,
    inlineMaxBytes: opts.inlineMaxBytes !== undefined ? opts.inlineMaxBytes : explicitInline,
    exposeFilePath: opts.exposeFilePath !== undefined ? opts.exposeFilePath : transport !== 'http',
    secret: opts.artifactSecret,
  });
  return {
    transport,
    token,
    hasToken: !!token,
    allowGuest,
    publicBaseUrl,
    env,
    api,
    store,
    resolveFile: (file, maxBytes, defaultExt = 'bin', resolveOpts = {}) => resolveFileInput(file, {
      maxBytes,
      fetchUrlImpl: opts.fetchUrlImpl,
      lookupImpl: opts.lookupImpl,
      defaultExt,
      fetchTimeoutMs: resolveOpts.fetchTimeoutMs ?? numEnv(env.MCP_URL_FETCH_TIMEOUT_MS, 60000),
    }),
    deliver: (buffer, meta) => store.put(buffer, meta, { baseUrl: publicBaseUrl }),
    close: () => { if (!opts.artifactStore) store.close(); },
  };
}
