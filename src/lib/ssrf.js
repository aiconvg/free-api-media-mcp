// 公网 URL 拉取（防 SSRF）：
// - 仅允许 http/https，拒绝内嵌账号密码、localhost/.local/.internal 主机名；
// - DNS 解析所有地址并拒绝私网/回环/链路本地/保留/组播/元数据地址；
// - 连接时用自定义 lookup 固定到已校验 IP，避免 DNS rebinding；
// - 重定向手动跟随，每一跳重新校验；限制重定向次数、耗时与体积。
import dns from 'node:dns/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { ToolError } from './errors.js';

function isPrivateIPv4(ip) {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 169 && b === 254) return true; // link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true; // multicast + reserved
  return false;
}

function ipv4FromInt(n) {
  return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

function ipv6ToBigInt(address) {
  const addr = String(address || '').toLowerCase().split('%')[0];
  let expanded = addr;
  if (expanded.includes('.')) {
    const lastColon = expanded.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4 = expanded.slice(lastColon + 1).split('.').map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    expanded = `${expanded.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  let groups;
  if (expanded.includes('::')) {
    const idx = expanded.indexOf('::');
    if (expanded.indexOf('::', idx + 1) !== -1) return null;
    const left = expanded.slice(0, idx);
    const right = expanded.slice(idx + 2);
    const l = left ? left.split(':') : [];
    const r = right ? right.split(':') : [];
    const missing = 8 - l.length - r.length;
    if (missing < 0) return null;
    groups = [...l, ...Array(missing).fill('0'), ...r];
  } else {
    groups = expanded.split(':');
  }
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g, 16)), 0n);
}

function isPrivateIPv6(raw) {
  const v = ipv6ToBigInt(raw);
  if (v === null) return true;
  const top96 = v >> 32n;
  if (top96 === 0n) return true; // ::/96（含 ::、::1、IPv4-compatible）
  if (top96 === 0xffffn) return isPrivateIPv4(ipv4FromInt(Number(v & 0xffffffffn))); // ::ffff:0:0/96
  if (top96 === 0x64ff9b0000000000000000n) {
    return isPrivateIPv4(ipv4FromInt(Number(v & 0xffffffffn))); // 64:ff9b::/96 NAT64
  }
  const top32 = v >> 96n;
  if ((top32 >> 16n) === 0x2002n) return true; // 2002::/16 6to4（可嵌入内网 IPv4，直接拒绝）
  if ((top32 >> 16n) === 0x2001n && (top32 & 0xffffn) === 0n) return true; // 2001::/32 Teredo
  if (top32 === 0x20010db8n) return true; // 2001:db8::/32 文档地址
  const g0 = Number(v >> 112n);
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

export function isPrivateIp(address) {
  const raw = String(address || '').trim().replace(/^\[|\]$/g, '');
  if (!raw) return true;
  const mapped = raw.toLowerCase().startsWith('::ffff:') && raw.includes('.') ? raw.slice(7) : raw;
  if (net.isIPv4(mapped)) return isPrivateIPv4(mapped);
  if (!net.isIPv6(raw)) return true; // 未知格式按不安全处理
  return isPrivateIPv6(raw);
}

function parseAndValidateUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || ''));
  } catch {
    throw new ToolError('INVALID_PARAM', 'file.url 不是合法的 URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new ToolError('URL_NOT_ALLOWED', 'file.url 仅支持 http/https');
  }
  if (u.username || u.password) {
    throw new ToolError('URL_NOT_ALLOWED', 'file.url 不允许包含账号密码');
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new ToolError('URL_NOT_ALLOWED', 'file.url 不允许指向本机或内网主机名');
  }
  return u;
}

export async function assertPublicHttpUrl(rawUrl, { lookupImpl = dns.lookup } = {}) {
  const url = parseAndValidateUrl(rawUrl);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const literalFamily = net.isIP(hostname);
  let addrs;
  if (literalFamily) {
    addrs = [{ address: hostname, family: literalFamily }];
  } else {
    try {
      addrs = await lookupImpl(hostname, { all: true, verbatim: true });
    } catch (e) {
      throw new ToolError('FILE_FETCH_FAILED', `无法解析文件域名：${hostname}`);
    }
  }
  if (!Array.isArray(addrs)) addrs = [addrs];
  if (!addrs.length) throw new ToolError('FILE_FETCH_FAILED', `无法解析文件域名：${hostname}`);
  for (const a of addrs) {
    if (isPrivateIp(a?.address)) {
      throw new ToolError('URL_NOT_ALLOWED', 'file.url 不允许指向私网/回环/链路本地/保留地址');
    }
  }
  return { url, addresses: addrs };
}

function requestOnce(url, address, maxBytes, timeoutMs) {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const client = isHttps ? https : http;
    const family = net.isIP(address) || 4;
    const options = {
      protocol: url.protocol,
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        'User-Agent': 'free-api-image-mcp/0.1',
        Accept: '*/*',
      },
      lookup: (_hostname, _opts, cb) => cb(null, address, family),
    };
    const req = client.request(options, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        resolve({ redirect: res.headers.location, status });
        return;
      }
      if (status !== 200) {
        res.resume();
        reject(new ToolError('FILE_FETCH_FAILED', `下载文件失败（HTTP ${status}）`));
        return;
      }
      const declared = Number(res.headers['content-length'] || 0);
      if (declared && declared > maxBytes) {
        res.destroy();
        reject(new ToolError('PAYLOAD_TOO_LARGE', `文件超过 ${(maxBytes / 1024 / 1024).toFixed(1)}MB 上限`));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy();
          reject(new ToolError('PAYLOAD_TOO_LARGE', `文件超过 ${(maxBytes / 1024 / 1024).toFixed(1)}MB 上限`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        resolve({
          status,
          buffer: Buffer.concat(chunks),
          contentType: res.headers['content-type'] || '',
        });
      });
      res.on('error', (e) => reject(new ToolError('FILE_FETCH_FAILED', `下载文件失败：${e?.message || e}`)));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', (e) => reject(new ToolError('FILE_FETCH_FAILED', `下载文件失败：${e?.message || e}`)));
    req.end();
  });
}

export async function fetchPublicUrl(rawUrl, opts = {}) {
  const {
    maxBytes = 20 * 1024 * 1024,
    timeoutMs = 30000,
    maxRedirects = 3,
    lookupImpl = dns.lookup,
  } = opts;
  let current = String(rawUrl || '');
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const { url, addresses } = await assertPublicHttpUrl(current, { lookupImpl });
    const picked = addresses[0];
    const out = await requestOnce(url, picked.address, maxBytes, timeoutMs);
    if (out.redirect) {
      if (hop === maxRedirects) throw new ToolError('FILE_FETCH_FAILED', '文件 URL 重定向次数过多');
      current = new URL(out.redirect, url).href;
      continue;
    }
    return {
      buffer: out.buffer,
      contentType: out.contentType || '',
      finalUrl: url.href,
      filename: decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() || ''),
    };
  }
  throw new ToolError('FILE_FETCH_FAILED', '文件 URL 重定向次数过多');
}
