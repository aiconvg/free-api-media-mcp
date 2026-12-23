// 产物统一 TTL 存储：文件落盘（私有目录），签名下载链接或 stdio 本地路径，
// 过期后由访问时检查 + 定时器兜底清理。日志/URL 不包含令牌或原始输入。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ToolError } from './errors.js';

function safeName(name) {
  const s = String(name || 'artifact.bin').replace(/[\x00-\x1f\x7f/\\"<>|:*?]/g, '_').replace(/^\.+/, '');
  return (s || 'artifact.bin').slice(0, 120);
}

export function createArtifactStore(opts = {}) {
  const namespace = opts.namespace || 'image';
  const dir = opts.dir || path.join(os.tmpdir(), 'free-api-mcp-artifacts', namespace);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ttlMs = Math.max(1000, Number(opts.ttlMs) || 3600 * 1000);
  const inlineMaxBytes = Math.max(0, Number(opts.inlineMaxBytes) || 0);
  const exposeFilePath = opts.exposeFilePath === true;
  const secret = opts.secret || crypto.randomBytes(32).toString('hex');
  const records = new Map();

  function deleteRecord(rec) {
    records.delete(rec.id);
    try { fs.unlinkSync(rec.filePath); } catch { /* ignore */ }
  }

  function cleanup(now = Date.now()) {
    for (const rec of records.values()) {
      if (rec.expiresAt <= now) deleteRecord(rec);
    }
  }
  const timer = setInterval(() => cleanup(), Math.min(60_000, Math.max(1000, Math.floor(ttlMs / 2))));
  timer.unref?.();

  function sign(id, exp) {
    return crypto.createHmac('sha256', secret).update(`${id}.${exp}`).digest('hex');
  }

  function put(buffer, meta = {}, { baseUrl = '' } = {}) {
    cleanup();
    const id = crypto.randomBytes(12).toString('hex');
    const filename = safeName(meta.filename || 'artifact.bin');
    const filePath = path.join(dir, `${id}-${filename}`);
    fs.writeFileSync(filePath, buffer, { mode: 0o600 });
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const record = {
      id,
      filename,
      mime: meta.mime || 'application/octet-stream',
      bytes: buffer.length,
      sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
      createdAt: new Date(now).toISOString(),
      expiresAt,
      expiresAtIso: new Date(expiresAt).toISOString(),
      filePath,
    };
    records.set(id, record);
    const out = {
      artifact_id: id,
      filename,
      mime: record.mime,
      bytes: record.bytes,
      sha256: record.sha256,
      created_at: record.createdAt,
      expires_at: record.expiresAtIso,
      ttl_seconds: Math.round(ttlMs / 1000),
    };
    if (baseUrl) {
      const exp = expiresAt;
      const sig = sign(id, exp);
      out.download_url = `${String(baseUrl).replace(/\/+$/, '')}/artifacts/${id}/${encodeURIComponent(filename)}?exp=${exp}&sig=${sig}`;
    }
    if (exposeFilePath) out.file_path = filePath;
    if (inlineMaxBytes > 0 && buffer.length <= inlineMaxBytes) out.base64 = buffer.toString('base64');
    return out;
  }

  function download(id, expRaw, sig) {
    cleanup();
    const rec = records.get(String(id || ''));
    if (!rec) throw new ToolError('INVALID_PARAM', '产物不存在或已过期');
    const exp = Number(expRaw);
    if (!Number.isFinite(exp) || exp <= Date.now()) {
      deleteRecord(rec);
      throw new ToolError('INVALID_PARAM', '产物下载链接已过期');
    }
    const expected = sign(rec.id, exp);
    const a = Buffer.from(String(sig || ''), 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new ToolError('AUTH_INVALID', '产物下载签名无效');
    }
    return rec;
  }

  function close() {
    clearInterval(timer);
  }

  return { dir, ttlMs, inlineMaxBytes, exposeFilePath, put, download, cleanup, close, _records: records };
}
