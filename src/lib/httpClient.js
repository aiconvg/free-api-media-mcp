// 上游 02 公开端点客户端：
// - 复用网页登录 Bearer JWT（Authorization）识别用户、共享日额度与共享额度包；
// - 调用前用只读 /api/<cap>-gate/quota 预检身份，防止无效令牌被 02 静默降级成游客、把额度打到 MCP 服务器 IP；
// - 错误统一映射为 ToolError；日志不打印令牌/请求体。
import crypto from 'node:crypto';
import { logger } from '../logger.js';
import { ToolError } from './errors.js';

function mapHttpError(status, payload, fallbackText = '') {
  const message = String(payload?.message || payload?.error || fallbackText || '').trim().slice(0, 300);
  const details = {};
  for (const k of ['code', 'error', 'capability', 'used', 'limit', 'resetAt', 'action', 'retryAfter', 'success']) {
    if (payload && payload[k] !== undefined) details[k] = payload[k];
  }
  if (status === 401) return new ToolError('AUTH_REQUIRED', message || '需要登录令牌（Bearer JWT）', details);
  if (status === 403) return new ToolError('AUTH_INVALID', message || '令牌无效或无权访问', details);
  if (status === 429) return new ToolError('QUOTA_EXCEEDED', message || '今日额度已用完或并发任务已达上限', details);
  if (status === 413) return new ToolError('PAYLOAD_TOO_LARGE', message || '文件或请求体过大', details);
  if (status === 503 || status === 504) return new ToolError('SERVICE_UNAVAILABLE', message || '上游服务暂时不可用', details);
  if (status >= 400 && status < 500) return new ToolError('INVALID_PARAM', message || `上游拒绝请求（HTTP ${status}）`, details);
  return new ToolError('UPSTREAM_ERROR', message || `上游异常（HTTP ${status}）`, details);
}

function parseJsonBuffer(buffer) {
  if (!buffer || !buffer.length) return null;
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    return null;
  }
}

export function createApiClient(opts = {}) {
  const baseUrl = String(opts.baseUrl || '').replace(/\/+$/, '');
  const token = opts.token || '';
  const allowGuest = opts.allowGuest === true;
  const clientIp = opts.clientIp || '';
  const fetchImpl = opts.fetchImpl || fetch;
  const defaultTimeoutMs = Number(opts.timeoutMs) || 120_000;
  const preflightCacheMs = Number(opts.preflightCacheMs ?? 0);
  const preflightCache = new Map();

  function requireBaseUrl() {
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      throw new ToolError('CONFIG_ERROR', 'FREE_API_BASE_URL 未配置或不是合法 http/https 地址');
    }
  }

  function authHeaders() {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    else if (!allowGuest) {
      throw new ToolError('AUTH_REQUIRED', '未配置免费 API 令牌：请设置 FREE_API_TOKEN（02 网站登录 Bearer JWT）或通过 X-Free-Api-Token / Authorization: Bearer 传入');
    }
    return headers;
  }

  async function rawFetch(method, path, { headers = {}, body, timeoutMs = defaultTimeoutMs } = {}) {
    requireBaseUrl();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();
    try {
      const opts = { method, headers, signal: controller.signal };
      if (body !== undefined) opts.body = body;
      const res = await fetchImpl(`${baseUrl}${path}`, opts);
      const buffer = Buffer.from(await res.arrayBuffer());
      logger.info('upstream.call', { method, path: path.split('?')[0], status: res.status, ms: Date.now() - started });
      return { res, buffer };
    } catch (e) {
      logger.warn('upstream.network_error', { method, path: path.split('?')[0], ms: Date.now() - started, error: String(e?.name || e) });
      if (e?.name === 'AbortError') throw new ToolError('SERVICE_UNAVAILABLE', '上游请求超时，请稍后重试');
      throw new ToolError('SERVICE_UNAVAILABLE', '上游网络不可达，请稍后重试');
    } finally {
      clearTimeout(timer);
    }
  }

  function tokenFingerprint() {
    return token ? crypto.createHash('sha256').update(token).digest('hex').slice(0, 16) : 'guest';
  }

  async function quota(cap) {
    requireBaseUrl();
    const headers = authHeaders();
    const { res, buffer } = await rawFetch('GET', `/api/${encodeURIComponent(cap)}-gate/quota`, { headers, timeoutMs: 15_000 });
    const payload = parseJsonBuffer(buffer);
    if (!res.ok) throw mapHttpError(res.status, payload, buffer.toString('utf8').slice(0, 200));
    if (!payload || typeof payload !== 'object') {
      throw new ToolError('UPSTREAM_ERROR', '额度接口返回格式异常');
    }
    if (token && payload.identity !== 'u') {
      throw new ToolError('AUTH_INVALID', '访问令牌无效或已过期（需要 02 网站登录 Bearer JWT；不会降级为游客）');
    }
    return payload;
  }

  async function preflight(cap) {
    if (!token) {
      if (allowGuest) return;
      throw new ToolError('AUTH_REQUIRED', '未配置免费 API 令牌：请设置 FREE_API_TOKEN（02 网站登录 Bearer JWT）');
    }
    const key = `${cap}:${tokenFingerprint()}`;
    const hit = preflightCache.get(key);
    if (hit && hit.expiresAt > Date.now()) return;
    await quota(cap);
    if (preflightCacheMs > 0) preflightCache.set(key, { expiresAt: Date.now() + preflightCacheMs });
  }

  async function request(cap, path, { method = 'POST', headers = {}, body, timeoutMs = defaultTimeoutMs, skipPreflight = false } = {}) {
    if (!skipPreflight) await preflight(cap);
    requireBaseUrl();
    const merged = { ...authHeaders(), ...headers };
    const { res, buffer } = await rawFetch(method, path, { headers: merged, body, timeoutMs });
    const contentType = String(res.headers.get('content-type') || '');
    const json = /json/i.test(contentType) || (!contentType && buffer.length && buffer[0] === 0x7b)
      ? parseJsonBuffer(buffer)
      : null;
    if (!res.ok) throw mapHttpError(res.status, json, buffer.toString('utf8').slice(0, 200));
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
      contentType,
      buffer,
      json,
      text: () => buffer.toString('utf8'),
    };
  }

  async function requestJson(cap, path, payload, opts = {}) {
    return request(cap, path, {
      method: opts.method || 'POST',
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      body: JSON.stringify(payload ?? {}),
      ...opts,
    });
  }

  return { request, requestJson, quota, preflight, baseUrl: () => baseUrl };
}
