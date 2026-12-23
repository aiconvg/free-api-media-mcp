#!/usr/bin/env node
// HTTP 冒烟：真实拉起 Streamable HTTP 服务 + mock 上游，验证鉴权透传、产物签名下载与端点状态。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startMockMediaUpstream, AUDIO_BYTES, VIDEO_BYTES } from './mockMediaUpstream.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-mcp-http-'));
const mock = await startMockMediaUpstream();
const port = 18624 + Math.floor(Math.random() * 1500);
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['src/index.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    ...process.env,
    MCP_TRANSPORT: 'http',
    MCP_HTTP_PORT: String(port),
    FREE_API_BASE_URL: mock.url,
    MCP_ARTIFACT_DIR: tmpDir,
    MCP_ARTIFACT_TTL_SEC: '60',
    LOG_LEVEL: 'error',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (c) => { stderr += c.toString(); });

let failed = 0;
const check = (name, ok, detail = '') => {
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (!ok) failed += 1;
};
async function waitReady() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return await r.json();
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`HTTP 服务未就绪：${stderr.slice(-500)}`);
}

let client = null;
let alt = null;
try {
  const health = await waitReady();
  check('GET /healthz', health.ok === true && health.name === 'free-api-media' && health.tools === 9, JSON.stringify(health));
  const ver = await (await fetch(`${base}/version`)).json();
  check('GET /version', ver.name === 'free-api-media' && ver.tools === 9);

  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: 'Bearer good-token' } },
  });
  client = new Client({ name: 'media-http-smoke', version: '0.0.1' });
  await client.connect(transport);
  const listed = await client.listTools();
  check('POST /mcp initialize + tools/list', listed.tools?.length === 9, `got ${listed.tools?.length}`);

  const res = await client.callTool({
    name: 'convert_audio',
    arguments: { file: { base64: Buffer.from(AUDIO_BYTES).toString('base64'), filename: 'a.mp3' }, to: 'mp3' },
  });
  const out = JSON.parse(res.content?.[0]?.text || '{}');
  check('HTTP 音频调用成功并返回签名下载 URL', !res.isError && out.output?.download_url?.startsWith(`${base}/artifacts/`)
    && !out.output?.file_path && out.output?.base64 === undefined);
  const dl = await fetch(out.output.download_url);
  const dlBuf = Buffer.from(await dl.arrayBuffer());
  check('GET /artifacts 下载音频内容正确', dl.status === 200 && dlBuf.equals(AUDIO_BYTES)
    && (dl.headers.get('content-type') || '').includes('audio/mpeg'));

  const tampered = new URL(out.output.download_url);
  tampered.searchParams.set('sig', '0'.repeat(64));
  check('篡改产物签名返回 403', (await fetch(tampered)).status === 403);
  const missing = await fetch(`${base}/artifacts/nope/a.mp3?exp=1&sig=x`);
  check('不存在产物返回 404', missing.status === 404);

  const sub = await client.callTool({
    name: 'submit_video_job',
    arguments: { type: 'compress', file: { base64: Buffer.from(VIDEO_BYTES).toString('base64'), filename: 'clip.mp4' }, target_mb: 5 },
  });
  const subOut = JSON.parse(sub.content?.[0]?.text || '{}');
  const jobId = subOut.job?.job_id;
  const mockJob = mock.state.jobs.get(jobId);
  mockJob.status = 'succeeded';
  mockJob.result = { outName: 'clip-compressed.mp4', mime: 'video/mp4', format: 'mp4', outputBytes: VIDEO_BYTES.length, duration: 5, elapsedMs: 42 };
  const dlJob = await client.callTool({ name: 'download_job_result', arguments: { job_id: jobId } });
  const dlJobOut = JSON.parse(dlJob.content?.[0]?.text || '{}');
  check('HTTP 下载视频任务结果返回签名 URL', !dlJob.isError && dlJobOut.output?.download_url?.startsWith(`${base}/artifacts/`)
    && dlJobOut.output?.filename === 'clip-compressed.mp4');
  const dlVideo = await fetch(dlJobOut.output.download_url);
  const dlVideoBuf = Buffer.from(await dlVideo.arrayBuffer());
  check('GET /artifacts 下载视频内容正确', dlVideo.status === 200 && dlVideoBuf.equals(VIDEO_BYTES)
    && (dlVideo.headers.get('content-type') || '').includes('video/mp4'));

  alt = new Client({ name: 'media-http-alt-token', version: '0.0.1' });
  await alt.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { 'X-Free-Api-Token': 'good-token' } },
  }));
  const altQ = await alt.callTool({ name: 'get_quota', arguments: { capability: 'audio' } });
  const altQj = JSON.parse(altQ.content?.[0]?.text || '{}');
  check('X-Free-Api-Token 请求头可用', !altQ.isError && altQj.identity === 'u' && altQj.limit === 20);

  const anon = new Client({ name: 'media-http-anon', version: '0.0.1' });
  await anon.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const anonCall = await anon.callTool({ name: 'get_quota', arguments: {} });
  check('HTTP 无令牌返回 [AUTH_REQUIRED]', anonCall.isError === true && (anonCall.content?.[0]?.text || '').includes('[AUTH_REQUIRED]'));
  const badClient = new Client({ name: 'media-http-bad', version: '0.0.1' });
  await badClient.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: 'Bearer bad-token' } },
  }));
  const badCall = await badClient.callTool({ name: 'get_quota', arguments: {} });
  check('HTTP 无效令牌返回 [AUTH_INVALID]', badCall.isError === true && (badCall.content?.[0]?.text || '').includes('[AUTH_INVALID]'));
  await badClient.close().catch(() => {});
  await anon.close().catch(() => {});

  const getMcp = await fetch(`${base}/mcp`);
  check('GET /mcp → 405 Allow: POST', getMcp.status === 405 && getMcp.headers.get('allow') === 'POST');
  const sse = await fetch(`${base}/sse`);
  check('GET /sse → 404', sse.status === 404);
  const badJson = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' });
  check('非法 JSON → 400 JSON', badJson.status === 400 && (badJson.headers.get('content-type') || '').includes('application/json'));
} catch (e) {
  check('HTTP 冒烟异常', false, e?.stack || String(e));
} finally {
  if (client) await client.close().catch(() => {});
  if (alt) await alt.close().catch(() => {});
  await mock.close();
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 1500);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
