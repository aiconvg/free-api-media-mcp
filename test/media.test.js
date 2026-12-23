#!/usr/bin/env node
// 媒体 MCP 单测（离线 mock 上游）：音频 3 个同步工具 + 视频异步任务 5 个工具 + 额度，
// 覆盖参数契约、分段上传、状态机、错误映射、鉴权、SSRF、TTL 与超限校验。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { startMockMediaUpstream, AUDIO_BYTES, VIDEO_BYTES, PNG_BYTES } from './mockMediaUpstream.js';
import { createContext } from '../src/context.js';
import { createArtifactStore } from '../src/lib/artifacts.js';
import { fetchPublicUrl } from '../src/lib/ssrf.js';
import { resolveFileInput } from '../src/lib/fileInput.js';
import { ToolError } from '../src/lib/errors.js';
import {
  TOOLS,
  convertAudioTool,
  mergeAudioTool,
  extractAudioTool,
  submitVideoJobTool,
  submitVideoPartsJobTool,
  getJobTool,
  downloadJobResultTool,
  cancelJobTool,
  getQuotaTool,
} from '../src/tools/index.js';

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (ok) passed++; else failed++;
};
const expectCode = async (fn, code) => {
  try {
    await fn();
    return { ok: false, detail: '未抛错' };
  } catch (e) {
    return { ok: e instanceof ToolError && e.code === code, detail: `${e?.name}:${e?.code}:${e?.message}`, error: e };
  }
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-mcp-test-'));
const mock = await startMockMediaUpstream();
try {
  const b64 = (buf) => Buffer.from(buf).toString('base64');
  const fileOf = (buf, filename) => ({ base64: b64(buf), filename });
  const audioFile = (filename = 'song.mp3') => fileOf(AUDIO_BYTES, filename);
  const videoFile = (filename = 'clip.mp4') => fileOf(VIDEO_BYTES, filename);
  const makeCtx = (extra = {}) => createContext({
    transport: 'stdio',
    env: {
      FREE_API_BASE_URL: mock.url,
      MCP_ARTIFACT_DIR: tmpDir,
      MCP_ARTIFACT_TTL_SEC: '60',
      MCP_INLINE_MAX_BYTES: '1048576',
      ...(extra.env || {}),
    },
    token: extra.token !== undefined ? extra.token : 'good-token',
    allowGuest: extra.allowGuest,
    fetchUrlImpl: extra.fetchUrlImpl,
  });
  const lastReq = (pathname) => mock.state.requests.filter((r) => r.path === pathname).pop();

  // 1) SSRF 与文件输入
  const rPrivate = await expectCode(() => fetchPublicUrl('http://127.0.0.1:3001/a.mp3'), 'URL_NOT_ALLOWED');
  check('媒体 URL 拉取拒绝 loopback', rPrivate.ok, rPrivate.detail);
  const rMeta = await expectCode(() => fetchPublicUrl('http://169.254.169.254/latest/meta-data'), 'URL_NOT_ALLOWED');
  check('媒体 URL 拉取拒绝云元数据地址', rMeta.ok, rMeta.detail);
  const rV6 = await expectCode(() => fetchPublicUrl('http://[::ffff:7f00:1]/a.mp4'), 'URL_NOT_ALLOWED');
  check('媒体 URL 拉取拒绝 IPv4-mapped IPv6 回环', rV6.ok, rV6.detail);
  const rBadB64 = await expectCode(() => resolveFileInput({ base64: 'not base64 !!!' }, { maxBytes: 1024 }), 'INVALID_PARAM');
  check('非法 Base64 映射 INVALID_PARAM', rBadB64.ok, rBadB64.detail);
  const rTooBig = await expectCode(() => resolveFileInput({ base64: b64(Buffer.alloc(32, 1)) }, { maxBytes: 16 }), 'PAYLOAD_TOO_LARGE');
  check('Base64 超过单文件上限映射 PAYLOAD_TOO_LARGE', rTooBig.ok, rTooBig.detail);
  const dataUrlFile = await resolveFileInput({ base64: `data:audio/mpeg;base64,${b64(AUDIO_BYTES)}`, filename: 'noext' }, { maxBytes: 1024 * 1024 });
  check('Data URL 解码并补全扩展名', dataUrlFile.buffer.equals(AUDIO_BYTES) && dataUrlFile.filename === 'noext.mp3'
    && dataUrlFile.detected.ext === 'mp3');

  // 2) 工具注册表与 schema
  check('注册 9 个工具且名称唯一', TOOLS.length === 9 && new Set(TOOLS.map((t) => t.name)).size === 9
    && TOOLS.every((t) => t.inputSchema?.type === 'object' && t.outputSchema && t.annotations));
  check('convert_audio schema 校验格式/码率/裁剪/额外字段',
    convertAudioTool.zodSchema.safeParse({ file: audioFile(), to: 'exe' }).success === false
    && convertAudioTool.zodSchema.safeParse({ file: audioFile(), bitrate: 100 }).success === false
    && convertAudioTool.zodSchema.safeParse({ file: audioFile(), start: 5, end: 3 }).success === false
    && convertAudioTool.zodSchema.safeParse({ file: audioFile(), extra: 1 }).success === false);
  check('merge_audio schema 限制 2–6 个文件', mergeAudioTool.zodSchema.safeParse({ files: [audioFile()] }).success === false
    && mergeAudioTool.zodSchema.safeParse({ files: Array.from({ length: 7 }, () => audioFile()) }).success === false
    && mergeAudioTool.zodSchema.safeParse({ files: [audioFile(), audioFile()] }).success === true);
  check('submit_video_job schema 校验类型与参数边界',
    submitVideoJobTool.zodSchema.safeParse({ type: 'merge', file: videoFile() }).success === false
    && submitVideoJobTool.zodSchema.safeParse({ type: 'trim', file: videoFile() }).success === false
    && submitVideoJobTool.zodSchema.safeParse({ type: 'gif', file: videoFile(), start: 0, end: 20 }).success === false
    && submitVideoJobTool.zodSchema.safeParse({ type: 'frames', file: videoFile(), frame_mode: 'multi' }).success === false
    && submitVideoJobTool.zodSchema.safeParse({ type: 'frames', file: videoFile(), frame_mode: 'grid', width: 500 }).success === false
    && submitVideoJobTool.zodSchema.safeParse({ type: 'watermark', file: videoFile() }).success === false
    && submitVideoJobTool.zodSchema.safeParse({ type: 'speed', file: videoFile(), speed: 9 }).success === false
    && submitVideoJobTool.zodSchema.safeParse({ type: 'compress', file: videoFile(), extra: 1 }).success === false);
  check('submit_video_parts_job schema 校验分段数量与字幕位置',
    submitVideoPartsJobTool.zodSchema.safeParse({ type: 'merge', files: [videoFile()] }).success === false
    && submitVideoPartsJobTool.zodSchema.safeParse({ type: 'watermark', files: [videoFile(), fileOf(PNG_BYTES, 'logo.png'), videoFile()] }).success === false
    && submitVideoPartsJobTool.zodSchema.safeParse({ type: 'watermark', files: [videoFile(), fileOf(PNG_BYTES, 'logo.png')], position: 'bottom' }).success === false
    && submitVideoPartsJobTool.zodSchema.safeParse({ type: 'subtitle', files: [videoFile(), fileOf('x', 'a.srt')], position: 'c' }).success === false
    && submitVideoPartsJobTool.zodSchema.safeParse({ type: 'subtitle', files: [videoFile(), fileOf('x', 'a.srt')], position: 'bottom' }).success === true
    && submitVideoPartsJobTool.zodSchema.safeParse({ type: 'subtitle', files: [videoFile(), fileOf('x', 'a.srt')], position: 'top' }).success === true
    && submitVideoPartsJobTool.zodSchema.safeParse({ type: 'merge', files: [videoFile(), videoFile()], resolution: '720p', quality: 'high' }).success === true);
  check('job_id schema 拒绝路径字符', getJobTool.zodSchema.safeParse({ job_id: '../x' }).success === false
    && cancelJobTool.zodSchema.safeParse({ job_id: 'bad id' }).success === false
    && getQuotaTool.zodSchema.safeParse({ capability: 'video' }).success === false);

  // 3) 音频同步：convert / merge / extract
  const conv = await convertAudioTool.handler({
    file: audioFile('song.mp3'), to: 'mp3', bitrate: 192, start: 1, end: 5,
  }, makeCtx());
  const cReq = lastReq('/audio/v1/convert');
  check('convert_audio 查询参数与 raw body 正确', cReq.query.filename === 'song.mp3' && cReq.query.to === 'mp3'
    && cReq.query.bitrate === '192' && cReq.query.start === '1' && cReq.query.end === '5'
    && cReq.body.equals(AUDIO_BYTES) && cReq.headers['content-type'] === 'application/octet-stream');
  check('convert_audio 响应头与产物正确', conv.format === 'mp3' && conv.mode === 'convert' && conv.bitrate === '192'
    && conv.parts === 1 && conv.input_bytes === AUDIO_BYTES.length && conv.output_bytes === AUDIO_BYTES.length
    && conv.input_duration === 12.5 && conv.duration === 4 && conv.elapsed_ms === 15
    && conv.output.filename === 'song.mp3' && conv.output.mime === 'audio/mpeg'
    && Buffer.from(conv.output.base64, 'base64').equals(AUDIO_BYTES)
    && conv.output.file_path && fs.existsSync(conv.output.file_path));

  const convFlac = await convertAudioTool.handler({ file: audioFile('song.wav'), to: 'flac', bitrate: 192 }, makeCtx());
  const fReq = lastReq('/audio/v1/convert');
  check('convert_audio 无损格式不传 bitrate 且元数据为 lossless', fReq.query.to === 'flac'
    && fReq.query.bitrate === undefined && convFlac.bitrate === 'lossless'
    && convFlac.output.filename === 'song.flac' && convFlac.output.mime === 'audio/flac');

  const merged = await mergeAudioTool.handler({
    files: [audioFile('a.mp3'), audioFile('b.mp3')], to: 'mp3', bitrate: 128,
  }, makeCtx());
  const mReq = lastReq('/audio/v1/merge');
  const manifest = JSON.parse(Buffer.from(String(mReq.headers['x-audio-merge-manifest']), 'base64').toString('utf8'));
  check('merge_audio manifest 与拼接 body 正确', manifest.length === 2 && manifest[0].name === 'a.mp3'
    && manifest[1].name === 'b.mp3' && manifest[0].size === AUDIO_BYTES.length
    && mReq.body.equals(Buffer.concat([AUDIO_BYTES, AUDIO_BYTES]))
    && mReq.query.filename === 'merged' && mReq.query.to === 'mp3' && mReq.query.bitrate === '128');
  check('merge_audio 响应与产物正确', merged.parts === 2 && merged.mode === 'merge' && merged.inputs.length === 2
    && merged.input_bytes === AUDIO_BYTES.length * 2 && merged.output.filename === 'merged.mp3'
    && merged.output.bytes === AUDIO_BYTES.length);

  const extracted = await extractAudioTool.handler({
    file: videoFile('clip.mp4'), to: 'm4a', bitrate: 256, start: 0, end: 2,
  }, makeCtx());
  const eReq = lastReq('/audio/v1/extract');
  check('extract_audio 端点/参数/产物正确', eReq.query.to === 'm4a' && eReq.query.bitrate === '256'
    && eReq.query.start === '0' && eReq.query.end === '2' && eReq.body.equals(VIDEO_BYTES)
    && extracted.mode === 'extract' && extracted.output.filename === 'clip.m4a'
    && extracted.output.mime === 'audio/mp4');

  // URL 输入
  const fromUrl = await convertAudioTool.handler({
    file: { url: 'https://cdn.example.com/a.mp3', filename: 'remote.mp3' },
  }, makeCtx({
    fetchUrlImpl: async (url) => ({ buffer: AUDIO_BYTES, contentType: 'audio/mpeg', filename: 'a.mp3', finalUrl: url }),
  }));
  check('convert_audio 支持 URL 输入', fromUrl.input.source === 'url' && fromUrl.input.url === 'https://cdn.example.com/a.mp3'
    && fromUrl.input.filename === 'remote.mp3' && fromUrl.output.filename === 'remote.mp3');
  const beforeSsrf = mock.state.processingCalls;
  const ssrfTool = await expectCode(() => convertAudioTool.handler({
    file: { url: 'http://127.0.0.1:3001/a.mp3' },
  }, makeCtx()), 'URL_NOT_ALLOWED');
  check('工具层 URL 输入内网地址被拦截且不调用上游', ssrfTool.ok && mock.state.processingCalls === beforeSsrf, ssrfTool.detail);

  // 4) 单文件视频任务：11 类参数映射
  const singleCases = [
    ['compress', { target_mb: 5, resolution: '720p' }, { targetMb: '5', resolution: '720p' }],
    ['trim', { start: 1, end: 3 }, { start: '1', end: '3' }],
    ['convert', { format: 'webm', quality: 'high', resolution: '480p' }, { format: 'webm', quality: 'high', resolution: '480p' }],
    ['gif', { start: 0, end: 10, width: 480, fps: 15 }, { start: '0', end: '10', width: '480', fps: '15' }],
    ['resize', { aspect: '1:1', resize_mode: 'pad', quality: 'small', resolution: '720p' }, { aspect: '1:1', mode: 'pad', quality: 'small', resolution: '720p' }],
    ['watermark', { text: 'hello', position: 'tl', size: 'large', opacity: 0.5, color: 'black' }, { kind: 'text', text: 'hello', position: 'tl', size: 'large', opacity: '0.5', color: 'black' }],
    ['frames', { frame_mode: 'single', image_format: 'png', time: 1.5 }, { mode: 'single', imageFormat: 'png', time: '1.5' }],
    ['frames', { frame_mode: 'grid', count: 6, width: 640 }, { mode: 'grid', count: '6', width: '640' }],
    ['frames', { frame_mode: 'multi', times: [3, 1, 2, 1], width: 320 }, { mode: 'multi', times: '1,2,3', width: '320' }],
    ['speed', { speed: 2.5 }, { speed: '2.5' }],
    ['rotate', { op: 'hflip' }, { op: 'hflip' }],
    ['mosaic', { style: 'blur', position: 'tl', size: 'large' }, { style: 'blur', position: 'tl', size: 'large' }],
    ['filter', { preset: 'mono', strength: 0.3 }, { preset: 'mono', strength: '0.3' }],
  ];
  let singleAllOk = true;
  let singleDetail = '';
  for (const [type, extraArgs, expected] of singleCases) {
    const args = { type, file: videoFile('clip.mp4'), ...extraArgs };
    const parsed = submitVideoJobTool.zodSchema.safeParse(args);
    if (!parsed.success) { singleAllOk = false; singleDetail = `${type} schema: ${parsed.error.issues[0]?.message}`; break; }
    const out = await submitVideoJobTool.handler(parsed.data, makeCtx());
    const req = lastReq('/video/v1/jobs');
    if (req.query.type !== type || req.query.filename !== 'clip.mp4') { singleAllOk = false; singleDetail = `${type} query type/filename`; break; }
    for (const [k, v] of Object.entries(expected)) {
      if (req.query[k] !== v) { singleAllOk = false; singleDetail = `${type} ${k}: got ${req.query[k]} want ${v}`; break; }
    }
    if (!singleAllOk) break;
    if (!req.body.equals(VIDEO_BYTES)) { singleAllOk = false; singleDetail = `${type} body`; break; }
    if (out.job.status !== 'queued' || out.options?.type !== type || !out.next?.poll) {
      singleAllOk = false; singleDetail = `${type} output`; break;
    }
  }
  check('submit_video_job 11 类任务参数映射与提交正确', singleAllOk, singleDetail);

  // 5) 多文件视频任务：merge / watermark(image) / subtitle
  const mergeRes = await submitVideoPartsJobTool.handler({
    type: 'merge', files: [videoFile('a.mp4'), videoFile('b.mp4')], resolution: '720p', quality: 'high',
  }, makeCtx());
  const mergeCreate = mock.state.requests.filter((r) => r.path === '/video/v1/jobs' && r.query.type === 'merge').pop();
  const mergePuts = mock.state.requests.filter((r) => r.method === 'PUT' && r.path.includes('/parts/'));
  const mergeCommit = mock.state.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/commit')).pop();
  check('submit_video_parts_job merge 创建参数与分段上传/commit 正确', mergeCreate.query.parts === '2'
    && mergeCreate.query.resolution === '720p' && mergeCreate.query.quality === 'high'
    && mergeCreate.body.length === 0 && mergePuts.length === 2 && mergePuts[0].body.equals(VIDEO_BYTES)
    && mergeCommit && mergeRes.job.status === 'queued' && mergeRes.inputs.length === 2
    && mergeRes.options.type === 'merge' && mergeRes.options.parts === 2);

  const beforeLogo = mock.state.processingCalls;
  const wmRes = await submitVideoPartsJobTool.handler({
    type: 'watermark', files: [videoFile('clip.mp4'), fileOf(PNG_BYTES, 'logo.png')],
    position: 'bl', size: 'small', opacity: 0.6,
  }, makeCtx());
  const wmCreate = mock.state.requests.filter((r) => r.path === '/video/v1/jobs' && r.query.type === 'watermark').pop();
  check('submit_video_parts_job 图片水印参数与分段正确', wmCreate.query.kind === 'image' && wmCreate.query.parts === '2'
    && wmCreate.query.position === 'bl' && wmCreate.query.size === 'small' && wmCreate.query.opacity === '0.6'
    && wmRes.job.status === 'queued' && wmRes.inputs[1].filename === 'logo.png');

  const srt = Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHello\n', 'utf8');
  const subRes = await submitVideoPartsJobTool.handler({
    type: 'subtitle', files: [videoFile('clip.mp4'), fileOf(srt, 'a.srt')], position: 'top', size: 'large',
  }, makeCtx());
  const subCreate = mock.state.requests.filter((r) => r.path === '/video/v1/jobs' && r.query.type === 'subtitle').pop();
  check('submit_video_parts_job 字幕烧录参数与分段正确', subCreate.query.parts === '2'
    && subCreate.query.position === 'top' && subCreate.query.size === 'large'
    && subRes.job.status === 'queued' && subRes.inputs[1].filename === 'a.srt');

  const beforeBadLogo = mock.state.processingCalls;
  const badLogo = await expectCode(() => submitVideoPartsJobTool.handler({
    type: 'watermark', files: [videoFile(), fileOf(Buffer.from('not-image'), 'logo.png')],
  }, makeCtx()), 'INVALID_PARAM');
  const badSub = await expectCode(() => submitVideoPartsJobTool.handler({
    type: 'subtitle', files: [videoFile(), fileOf(Buffer.from('no timeline'), 'a.srt')],
  }, makeCtx()), 'INVALID_PARAM');
  check('本地校验拒绝非法水印图/字幕且不调用上游', badLogo.ok && badSub.ok
    && mock.state.processingCalls === beforeBadLogo, `${badLogo.detail} / ${badSub.detail}`);

  // 分段上传失败时自动 cancel 释放名额
  const cancelCountBefore = mock.state.requests.filter((r) => r.path.endsWith('/cancel')).length;
  mock.state.fail = { status: 500, body: { ok: false, error: 'BOOM', message: 'mock upload fail' }, match: '/parts/' };
  const partFail = await expectCode(() => submitVideoPartsJobTool.handler({
    type: 'merge', files: [videoFile('a.mp4'), videoFile('b.mp4')],
  }, makeCtx()), 'UPSTREAM_ERROR');
  mock.state.fail = null;
  const cancelAfterFail = mock.state.requests.filter((r) => r.path.endsWith('/cancel'));
  check('分段上传失败后自动 cancel 释放任务名额', partFail.ok && cancelAfterFail.length === cancelCountBefore + 1
    && cancelAfterFail[cancelAfterFail.length - 1].method === 'POST', partFail.detail);

  // 6) get_job / download_job_result / cancel_job
  const created = await submitVideoJobTool.handler({ type: 'compress', file: videoFile('clip.mp4') }, makeCtx());
  const jobId = created.job.job_id;
  const mockJob = mock.state.jobs.get(jobId);
  mockJob.status = 'succeeded';
  mockJob.progress = 100;
  mockJob.result = {
    outName: 'clip-compressed.mp4', mime: 'video/mp4', format: 'mp4', outputBytes: VIDEO_BYTES.length,
    inputBytes: VIDEO_BYTES.length, inputDuration: 8.25, duration: 5, elapsedMs: 42, width: 1280, height: 720, meta: { type: 'compress' },
  };
  const got = await getJobTool.handler({ job_id: jobId }, makeCtx());
  check('get_job 返回归一化状态与结果元数据', got.job.job_id === jobId && got.job.type === 'compress'
    && got.job.status === 'succeeded' && got.job.progress === 100 && got.job.result?.out_name === 'clip-compressed.mp4'
    && got.job.result?.width === 1280 && got.job.result?.meta?.type === 'compress');
  const dl = await downloadJobResultTool.handler({ job_id: jobId }, makeCtx());
  check('download_job_result 保存 TTL 产物并解析响应头', dl.job_id === jobId && dl.format === 'mp4'
    && dl.output.filename === 'clip-compressed.mp4' && dl.output.mime === 'video/mp4'
    && dl.output.bytes === VIDEO_BYTES.length && dl.output.file_path && fs.existsSync(dl.output.file_path)
    && dl.input_bytes === VIDEO_BYTES.length && dl.output_bytes === VIDEO_BYTES.length
    && dl.duration === 5 && dl.elapsed_ms === 42);

  const queued = await submitVideoJobTool.handler({ type: 'trim', file: videoFile('clip.mp4'), start: 0, end: 1 }, makeCtx());
  const notReady = await expectCode(() => downloadJobResultTool.handler({ job_id: queued.job.job_id }, makeCtx()), 'INVALID_PARAM');
  check('任务未完成时下载映射 INVALID_PARAM（JOB_NOT_READY）', notReady.ok && notReady.detail.includes('尚未完成'), notReady.detail);
  mock.state.fail = { status: 410, body: { ok: false, error: 'JOB_EXPIRED', message: '结果已过期，请重新处理' }, match: '/result' };
  const expired = await expectCode(() => downloadJobResultTool.handler({ job_id: jobId }, makeCtx()), 'INVALID_PARAM');
  mock.state.fail = null;
  check('结果过期下载映射 INVALID_PARAM（JOB_EXPIRED）', expired.ok && expired.detail.includes('已过期'), expired.detail);
  const missing = await expectCode(() => getJobTool.handler({ job_id: 'no-such-job' }, makeCtx()), 'INVALID_PARAM');
  check('不存在的任务映射 INVALID_PARAM（JOB_NOT_FOUND）', missing.ok && missing.detail.includes('不存在'), missing.detail);

  const canceled = await cancelJobTool.handler({ job_id: queued.job.job_id }, makeCtx());
  check('cancel_job 取消任务并返回状态', canceled.job.job_id === queued.job.job_id && canceled.job.status === 'canceled'
    && canceled.job.cancel_requested === true && canceled.job.error?.code === 'CANCELED');
  const cancelAgain = await expectCode(() => cancelJobTool.handler({ job_id: queued.job.job_id }, makeCtx()), 'INVALID_PARAM');
  check('已取消任务再次取消映射 INVALID_PARAM（CANNOT_CANCEL）', cancelAgain.ok, cancelAgain.detail);

  // 7) 鉴权与游客模式
  const beforeAuth = mock.state.processingCalls;
  const noTok = await expectCode(() => convertAudioTool.handler({ file: audioFile() }, makeCtx({ token: '' })), 'AUTH_REQUIRED');
  check('未带令牌默认 AUTH_REQUIRED', noTok.ok, noTok.detail);
  const badTok = await expectCode(() => convertAudioTool.handler({ file: audioFile() }, makeCtx({ token: 'bad-token' })), 'AUTH_INVALID');
  check('无效令牌 AUTH_INVALID 且不降级游客、不调用处理端点', badTok.ok && mock.state.processingCalls === beforeAuth, badTok.detail);
  const guestQuota = await getQuotaTool.handler({ capability: 'audio' }, makeCtx({ token: '', allowGuest: true }));
  check('显式游客模式可查 audio 游客额度', guestQuota.capability === 'audio' && guestQuota.identity === 'ip'
    && guestQuota.tier === 'guest' && guestQuota.limit === 3);
  const guestAudio = await convertAudioTool.handler({ file: audioFile() }, makeCtx({ token: '', allowGuest: true }));
  const lastGuestReq = mock.state.requests.filter((r) => r.path === '/audio/v1/convert').pop();
  check('显式游客模式可调用且不带 Authorization', guestAudio.output.bytes > 0 && !lastGuestReq.headers.authorization);

  // 8) 额度与错误映射
  const q = await getQuotaTool.handler({}, makeCtx());
  check('get_quota 默认 audio 且返回身份/额度/共享额度包', q.capability === 'audio' && q.identity === 'u'
    && q.tier === 'free' && q.used === 1 && q.limit === 20 && q.remaining === 19
    && q.quotaPack?.remaining === 7 && q.packConfig?.calls === 50 && q.resetAt === '2026-12-24T00:00:00.000Z');

  mock.state.fail = { status: 429, body: { ok: false, error: 'QUOTA_EXCEEDED', message: '今日额度已用完' } };
  const r429 = await expectCode(() => convertAudioTool.handler({ file: audioFile() }, makeCtx()), 'QUOTA_EXCEEDED');
  check('上游 429 映射 QUOTA_EXCEEDED', r429.ok && r429.detail.includes('今日额度已用完'), r429.detail);

  mock.state.fail = { status: 429, body: { ok: false, error: 'VIDEO_USER_BUSY', message: '当前身份已有进行中的视频任务，请等待完成或取消后再提交' } };
  const rBusy = await expectCode(() => submitVideoJobTool.handler({ type: 'compress', file: videoFile() }, makeCtx()), 'QUOTA_EXCEEDED');
  check('VIDEO_USER_BUSY(429) 映射 QUOTA_EXCEEDED 并保留错误码', rBusy.ok && (rBusy.error?.details?.code || rBusy.error?.details?.error) === 'VIDEO_USER_BUSY', rBusy.detail);

  mock.state.fail = { status: 503, body: { ok: false, error: 'VIDEO_QUEUE_FULL', message: '视频任务队列已满，请稍后再试' } };
  const rFull = await expectCode(() => submitVideoJobTool.handler({ type: 'compress', file: videoFile() }, makeCtx()), 'SERVICE_UNAVAILABLE');
  check('VIDEO_QUEUE_FULL(503) 映射 SERVICE_UNAVAILABLE', rFull.ok && rFull.detail.includes('队列已满'), rFull.detail);

  for (const [status, code, label] of [
    [413, 'PAYLOAD_TOO_LARGE', '413 → PAYLOAD_TOO_LARGE'],
    [400, 'INVALID_PARAM', '400 → INVALID_PARAM'],
    [422, 'INVALID_PARAM', '422 → INVALID_PARAM'],
    [504, 'SERVICE_UNAVAILABLE', '504 → SERVICE_UNAVAILABLE'],
    [500, 'UPSTREAM_ERROR', '500 → UPSTREAM_ERROR'],
  ]) {
    mock.state.fail = { status, body: { ok: false, error: 'mock_failure', message: 'mock failure' } };
    const r = await expectCode(() => convertAudioTool.handler({ file: audioFile() }, makeCtx()), code);
    check(`上游 ${label}`, r.ok, r.detail);
  }
  mock.state.fail = null;

  // 9) 产物 TTL / 签名下载
  const store = createArtifactStore({ namespace: 'media-ttl-test', ttlMs: 1000, inlineMaxBytes: 0, exposeFilePath: false, secret: 'test-secret' });
  const a = store.put(Buffer.from('hello'), { mime: 'audio/mpeg', filename: 'a.mp3' }, { baseUrl: 'https://m.example' });
  const u = new URL(a.download_url);
  const exp = u.searchParams.get('exp');
  const sig = u.searchParams.get('sig');
  const rec = store.download(a.artifact_id, exp, sig);
  check('媒体产物签名下载可用且带 TTL 字段', rec.bytes === 5 && a.ttl_seconds >= 1 && a.expires_at);
  const badSig = await expectCode(() => Promise.resolve().then(() => store.download(a.artifact_id, exp, '0'.repeat(64))), 'AUTH_INVALID');
  check('媒体产物下载篡改签名被拒', badSig.ok, badSig.detail);
  await new Promise((r) => setTimeout(r, 1100));
  const expiredArt = await expectCode(() => Promise.resolve().then(() => store.download(a.artifact_id, exp, sig)), 'INVALID_PARAM');
  check('媒体产物过期后不可下载', expiredArt.ok, expiredArt.detail);
  store.close();
  void assert;
} catch (e) {
  check('单测未捕获异常', false, e?.stack || String(e));
} finally {
  await mock.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
