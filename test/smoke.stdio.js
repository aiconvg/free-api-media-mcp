#!/usr/bin/env node
// stdio 冒烟：真实拉起 MCP 子进程 + mock 上游，走 SDK initialize/tools/list/tools/call。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startMockMediaUpstream, AUDIO_BYTES, VIDEO_BYTES } from './mockMediaUpstream.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-mcp-stdio-'));
const mock = await startMockMediaUpstream();
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['src/index.js'],
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    ...process.env,
    MCP_TRANSPORT: 'stdio',
    FREE_API_BASE_URL: mock.url,
    FREE_API_TOKEN: 'good-token',
    MCP_ARTIFACT_DIR: tmpDir,
    MCP_ARTIFACT_TTL_SEC: '60',
    MCP_INLINE_MAX_BYTES: '1048576',
    LOG_LEVEL: 'error',
  },
  stderr: 'pipe',
});

let failed = 0;
const check = (name, ok, detail = '') => {
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (!ok) failed += 1;
};

const client = new Client({ name: 'media-stdio-smoke', version: '0.0.1' });
try {
  await client.connect(transport);
  const listed = await client.listTools();
  const tools = listed.tools || [];
  check('tools/list 返回 9 个工具', tools.length === 9, `got ${tools.length}`);
  check('工具名唯一且 schema/注解齐全', new Set(tools.map((t) => t.name)).size === tools.length
    && tools.every((t) => t.inputSchema?.type === 'object' && t.outputSchema && t.annotations));
  check('工具描述非空', tools.every((t) => typeof t.description === 'string' && t.description.length > 20));

  const audioRes = await client.callTool({
    name: 'convert_audio',
    arguments: { file: { base64: Buffer.from(AUDIO_BYTES).toString('base64'), filename: 'a.mp3' }, to: 'mp3', bitrate: 128 },
  });
  const audioOut = JSON.parse(audioRes.content?.[0]?.text || '{}');
  check('convert_audio 正常调用返回纯 JSON', !audioRes.isError && audioOut.output?.filename === 'a.mp3'
    && audioOut.output?.expires_at && audioOut.output?.mime === 'audio/mpeg'
    && audioRes.structuredContent?.output?.artifact_id === audioOut.output.artifact_id);
  check('stdio 音频产物落盘且小文件返回 Base64', audioOut.output?.file_path && fs.existsSync(audioOut.output.file_path)
    && Buffer.from(audioOut.output.base64, 'base64').equals(AUDIO_BYTES));

  const subRes = await client.callTool({
    name: 'submit_video_job',
    arguments: { type: 'compress', file: { base64: Buffer.from(VIDEO_BYTES).toString('base64'), filename: 'clip.mp4' }, target_mb: 5 },
  });
  const subOut = JSON.parse(subRes.content?.[0]?.text || '{}');
  check('submit_video_job 正常调用返回 job', !subRes.isError && subOut.job?.job_id && subOut.job?.status === 'queued'
    && subOut.next?.poll === 'get_job' && subOut.next?.download === 'download_job_result');
  const jobId = subOut.job.job_id;

  const mockJob = mock.state.jobs.get(jobId);
  mockJob.status = 'succeeded';
  mockJob.progress = 100;
  mockJob.result = { outName: 'clip-compressed.mp4', mime: 'video/mp4', format: 'mp4', outputBytes: VIDEO_BYTES.length, duration: 5, elapsedMs: 42 };
  const getRes = await client.callTool({ name: 'get_job', arguments: { job_id: jobId } });
  const getOut = JSON.parse(getRes.content?.[0]?.text || '{}');
  check('get_job 正常调用', !getRes.isError && getOut.job?.status === 'succeeded' && getOut.job?.result?.out_name === 'clip-compressed.mp4');
  const dlRes = await client.callTool({ name: 'download_job_result', arguments: { job_id: jobId } });
  const dlOut = JSON.parse(dlRes.content?.[0]?.text || '{}');
  check('download_job_result 正常调用', !dlRes.isError && dlOut.output?.filename === 'clip-compressed.mp4'
    && dlOut.output?.file_path && fs.existsSync(dlOut.output.file_path)
    && Buffer.from(dlOut.output.base64, 'base64').equals(VIDEO_BYTES));

  const partsRes = await client.callTool({
    name: 'submit_video_parts_job',
    arguments: {
      type: 'merge',
      files: [
        { base64: Buffer.from(VIDEO_BYTES).toString('base64'), filename: 'a.mp4' },
        { base64: Buffer.from(VIDEO_BYTES).toString('base64'), filename: 'b.mp4' },
      ],
    },
  });
  const partsOut = JSON.parse(partsRes.content?.[0]?.text || '{}');
  check('submit_video_parts_job 正常调用（创建+PUT+commit）', !partsRes.isError && partsOut.job?.status === 'queued'
    && partsOut.inputs?.length === 2 && mock.state.uploadCalls === 2);

  const cancelTarget = await client.callTool({
    name: 'submit_video_job',
    arguments: { type: 'trim', file: { base64: Buffer.from(VIDEO_BYTES).toString('base64'), filename: 'clip.mp4' }, start: 0, end: 1 },
  });
  const cancelTargetOut = JSON.parse(cancelTarget.content?.[0]?.text || '{}');
  const cancelRes = await client.callTool({ name: 'cancel_job', arguments: { job_id: cancelTargetOut.job.job_id } });
  const cancelOut = JSON.parse(cancelRes.content?.[0]?.text || '{}');
  check('cancel_job 正常调用', !cancelRes.isError && cancelOut.job?.status === 'canceled');

  const q = await client.callTool({ name: 'get_quota', arguments: { capability: 'audio' } });
  const qj = JSON.parse(q.content?.[0]?.text || '{}');
  check('get_quota 正常调用', !q.isError && qj.capability === 'audio' && qj.identity === 'u'
    && qj.limit === 20 && qj.quotaPack?.remaining === 7);

  const bad = await client.callTool({ name: 'submit_video_job', arguments: { type: 'merge', file: { base64: Buffer.from('x').toString('base64') } } });
  check('非法 type 返回 [INVALID_PARAM]', bad.isError === true && (bad.content?.[0]?.text || '').includes('[INVALID_PARAM]'));
  const ssrf = await client.callTool({ name: 'convert_audio', arguments: { file: { url: 'http://127.0.0.1:3001/a.mp3' } } });
  check('内网 URL 返回 [URL_NOT_ALLOWED]', ssrf.isError === true && (ssrf.content?.[0]?.text || '').includes('[URL_NOT_ALLOWED]'));
  const unknown = await client.callTool({ name: 'no_such_tool', arguments: {} });
  check('未知工具返回 [INVALID_PARAM]', unknown.isError === true && (unknown.content?.[0]?.text || '').includes('未知工具'));
} catch (e) {
  check('stdio 冒烟异常', false, e?.stack || String(e));
} finally {
  await client.close().catch(() => {});
  await mock.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
