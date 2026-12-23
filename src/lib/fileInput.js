// 统一文件输入：公网/OSS 签名 URL 或 Base64/Data URL。
import { ToolError } from './errors.js';
import { fetchPublicUrl } from './ssrf.js';

const MAGIC = [
  { ext: 'png', mime: 'image/png', test: (b) => b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { ext: 'jpg', mime: 'image/jpeg', test: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: 'webp', mime: 'image/webp', test: (b) => b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' },
  { ext: 'gif', mime: 'image/gif', test: (b) => b.length >= 6 && /^GIF8[79]a$/.test(b.toString('ascii', 0, 6)) },
  { ext: 'tiff', mime: 'image/tiff', test: (b) => b.length >= 4 && (b.toString('ascii', 0, 4) === 'II*\0' || b.toString('ascii', 0, 4) === 'MM\0*') },
  { ext: 'avif', mime: 'image/avif', test: (b) => b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp' && /^(avif|avis)/.test(b.toString('ascii', 8, 12)) },
  { ext: 'heic', mime: 'image/heic', test: (b) => b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp' && /^(heic|heix|hevc|hevx|mif1|msf1)/.test(b.toString('ascii', 8, 12)) },
  { ext: 'bmp', mime: 'image/bmp', test: (b) => b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d },
  { ext: 'pdf', mime: 'application/pdf', test: (b) => b.length >= 5 && b.toString('ascii', 0, 5) === '%PDF-' },
  { ext: 'zip', mime: 'application/zip', test: (b) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04 },
  { ext: 'wav', mime: 'audio/wav', test: (b) => b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE' },
  { ext: 'ogg', mime: 'audio/ogg', test: (b) => b.length >= 4 && b.toString('ascii', 0, 4) === 'OggS' },
  { ext: 'flac', mime: 'audio/flac', test: (b) => b.length >= 4 && b.toString('ascii', 0, 4) === 'fLaC' },
  { ext: 'mp3', mime: 'audio/mpeg', test: (b) => b.length >= 3 && (b.toString('ascii', 0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) },
  { ext: 'mp4', mime: 'video/mp4', test: (b) => b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp' },
];

export function sniffBuffer(buffer) {
  for (const m of MAGIC) {
    if (m.test(buffer)) return { ext: m.ext, mime: m.mime };
  }
  return { ext: 'bin', mime: 'application/octet-stream' };
}

export function sanitizeFilename(name, fallback = 'file.bin') {
  let s = String(name || '').replace(/\\/g, '/').split('/').pop() || '';
  s = s.replace(/[\x00-\x1f\x7f"<>|:*?]/g, '_').trim().replace(/^\.+/, '');
  if (!s) s = fallback;
  if (s.length > 120) {
    const i = s.lastIndexOf('.');
    const ext = i > 0 && s.length - i <= 12 ? s.slice(i) : '';
    s = s.slice(0, 120 - ext.length) + ext;
  }
  return s;
}

function mimeFromExt(filename) {
  const m = /\.([a-z0-9]+)$/i.exec(String(filename || ''));
  const ext = (m ? m[1] : '').toLowerCase();
  const found = MAGIC.find((x) => x.ext === ext || (ext === 'jpeg' && x.ext === 'jpg') || (ext === 'tif' && x.ext === 'tiff'));
  return found ? found.mime : '';
}

function decodeBase64(raw, maxBytes) {
  let s = String(raw || '').trim();
  let mime = '';
  let filenameHint = '';
  const dataUrl = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/is.exec(s);
  if (dataUrl) {
    mime = dataUrl[1] || '';
    s = dataUrl[2];
  }
  s = s.replace(/\s+/g, '');
  if (!s || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) {
    throw new ToolError('INVALID_PARAM', 'file.base64 不是合法的 Base64 或 Data URL');
  }
  const normalized = s.replace(/-/g, '+').replace(/_/g, '/');
  const approx = Math.floor((normalized.length * 3) / 4);
  if (approx > maxBytes + 4) {
    throw new ToolError('PAYLOAD_TOO_LARGE', `文件超过 ${(maxBytes / 1024 / 1024).toFixed(1)}MB 上限`);
  }
  const buffer = Buffer.from(normalized, 'base64');
  if (!buffer.length) throw new ToolError('INVALID_PARAM', 'file.base64 解码后为空');
  if (buffer.length > maxBytes) {
    throw new ToolError('PAYLOAD_TOO_LARGE', `文件超过 ${(maxBytes / 1024 / 1024).toFixed(1)}MB 上限`);
  }
  return { buffer, mime, filenameHint };
}

export async function resolveFileInput(input, opts = {}) {
  const {
    maxBytes = 20 * 1024 * 1024,
    fetchUrlImpl = fetchPublicUrl,
    lookupImpl = undefined,
    defaultExt = '',
    fetchTimeoutMs = 30000,
  } = opts;
  if (!input || typeof input !== 'object') {
    throw new ToolError('INVALID_PARAM', '缺少 file（需提供 url 或 base64 之一）');
  }
  const url = typeof input.url === 'string' ? input.url.trim() : '';
  const b64 = typeof input.base64 === 'string' ? input.base64.trim() : '';
  if (!!url === !!b64) {
    throw new ToolError('INVALID_PARAM', 'file 的 url 与 base64 必须且只能提供一个');
  }
  let buffer;
  let contentType = '';
  let hintName = '';
  let source = '';
  let finalUrl = '';
  if (url) {
    const fetched = await fetchUrlImpl(url, { maxBytes, lookupImpl, timeoutMs: fetchTimeoutMs });
    buffer = fetched.buffer;
    contentType = fetched.contentType || '';
    hintName = fetched.filename || '';
    source = 'url';
    finalUrl = fetched.finalUrl || url;
  } else {
    const decoded = decodeBase64(b64, maxBytes);
    buffer = decoded.buffer;
    contentType = decoded.mime || '';
    hintName = decoded.filenameHint || '';
    source = 'base64';
  }
  if (!buffer || !buffer.length) throw new ToolError('INVALID_PARAM', '文件内容为空');
  if (buffer.length > maxBytes) {
    throw new ToolError('PAYLOAD_TOO_LARGE', `文件超过 ${(maxBytes / 1024 / 1024).toFixed(1)}MB 上限`);
  }
  const sniffed = sniffBuffer(buffer);
  const fallbackExt = (sniffed.ext && sniffed.ext !== 'bin' ? sniffed.ext : defaultExt) || 'bin';
  let filename = sanitizeFilename(input.filename || hintName || `upload.${fallbackExt}`);
  if (!/\.[A-Za-z0-9]+$/.test(filename)) filename += `.${fallbackExt}`;
  const mime = sniffed.mime !== 'application/octet-stream' ? sniffed.mime : (contentType.split(';')[0].trim() || mimeFromExt(filename) || 'application/octet-stream');
  return {
    buffer,
    filename,
    mime,
    detected: sniffed,
    source,
    finalUrl: finalUrl || undefined,
    bytes: buffer.length,
  };
}
