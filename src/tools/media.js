// 媒体 MCP 工具：调用 02 现有 TinyFormats 音频端点（/audio/v1/convert|merge|extract）
// 与异步视频任务端点（/video/v1/jobs*），额度预检走 /api/audio-gate/quota。
// 输入文件统一支持公网/OSS URL 或 Base64；产物统一落 TTL 存储。
import { z } from 'zod';
import { ToolError } from '../lib/errors.js';
import { sniffBuffer } from '../lib/fileInput.js';

const MB = 1024 * 1024;
const MAX_AUDIO_BYTES = 50 * MB;
const MAX_VIDEO_EXTRACT_BYTES = 100 * MB;
const MAX_VIDEO_JOB_BYTES = 200 * MB;
const MAX_VIDEO_PARTS_TOTAL_BYTES = 400 * MB;
const MAX_LOGO_BYTES = 5 * MB;
const MAX_SUBTITLE_BYTES = 2 * MB;
const MAX_PARTS = 10;

const AUDIO_FORMATS = ['mp3', 'wav', 'm4a', 'flac', 'ogg', 'aac'];
const BITRATES = [64, 96, 128, 192, 256, 320];
const AUDIO_MIMES = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  aac: 'audio/aac',
};
const QUALITIES = ['high', 'standard', 'small'];
const RESOLUTIONS = ['original', '1080p', '720p', '480p'];
const VIDEO_FORMATS = ['mp4', 'webm', 'mov', 'mkv'];
const ASPECTS = ['original', '16:9', '9:16', '1:1', '4:3', '3:4'];
const RESIZE_MODES = ['crop', 'pad'];
const POSITIONS = ['tl', 'tc', 'tr', 'ml', 'c', 'mr', 'bl', 'bc', 'br'];
const WATERMARK_SIZES = ['small', 'medium', 'large'];
const WATERMARK_COLORS = ['white', 'black'];
const FRAME_MODES = ['single', 'grid', 'multi'];
const FRAME_COUNTS = [4, 6, 9];
const FRAME_WIDTHS = [320, 480, 640];
const FRAME_FORMATS = ['jpg', 'png'];
const GIF_WIDTHS = [240, 320, 480];
const GIF_FPS = [5, 10, 15];
const ROTATE_OPS = ['cw90', 'ccw90', '180', 'hflip', 'vflip'];
const MOSAIC_STYLES = ['mosaic', 'blur'];
const MOSAIC_SIZES = ['small', 'medium', 'large'];
const COLOR_PRESETS = ['warm', 'cool', 'vivid', 'mono', 'film', 'bright'];
const SUBTITLE_POSITIONS = ['bottom', 'top'];
const PARTS_POSITIONS = [...POSITIONS, ...SUBTITLE_POSITIONS];
const SUBTITLE_SIZES = ['small', 'medium', 'large'];
const SINGLE_JOB_TYPES = [
  'compress', 'trim', 'convert', 'gif', 'resize', 'watermark', 'frames',
  'speed', 'rotate', 'mosaic', 'filter',
];
const PARTS_JOB_TYPES = ['merge', 'watermark', 'subtitle'];
const JOB_STATUSES = ['uploading', 'queued', 'running', 'succeeded', 'failed', 'canceled', 'expired'];

const bitrateZod = z.union(BITRATES.map((n) => z.literal(n)));

const fileJson = {
  type: 'object',
  description: '输入文件：公网 URL / 带签名的 OSS URL（url），或 Base64 / Data URL（base64）；二选一',
  properties: {
    url: { type: 'string', format: 'uri', description: '公网 http(s) URL 或 OSS 签名 URL（服务端拉取，已做 SSRF 防护）' },
    base64: { type: 'string', description: 'Base64 或 data:<mime>;base64,...（小文件直接传；大视频建议用 url）' },
    filename: { type: 'string', maxLength: 120, description: '可选文件名（强烈建议带正确扩展名，如 .mp3/.mp4/.srt/.png）' },
  },
  additionalProperties: false,
};

const fileZod = z.object({
  url: z.string().url().optional(),
  base64: z.string().min(1).optional(),
  filename: z.string().max(120).optional(),
}).strict().refine((v) => !!v.url !== !!v.base64, {
  message: 'file.url 与 file.base64 必须且只能提供一个',
});

const fileOutput = {
  type: 'object',
  additionalProperties: true,
  properties: {
    artifact_id: { type: 'string' },
    filename: { type: 'string' },
    mime: { type: 'string' },
    bytes: { type: 'number' },
    sha256: { type: 'string' },
    created_at: { type: 'string' },
    expires_at: { type: 'string' },
    ttl_seconds: { type: 'number' },
    download_url: { type: 'string' },
    file_path: { type: 'string' },
    base64: { type: 'string' },
  },
};

const jobJson = {
  type: 'object',
  additionalProperties: true,
  properties: {
    job_id: { type: 'string' },
    type: { type: 'string' },
    status: { type: 'string', enum: JOB_STATUSES },
    progress: { type: 'number' },
    cancel_requested: { type: 'boolean' },
    queue_position: { type: 'number' },
    queue_length: { type: 'number' },
    input_bytes: { type: 'number' },
    input_duration: { type: 'number' },
    expected_parts: { type: 'number' },
    received_parts: { type: 'number' },
    created_at: { type: 'string' },
    started_at: { type: ['string', 'null'] },
    finished_at: { type: ['string', 'null'] },
    expires_at: { type: ['string', 'null'] },
    result: { type: ['object', 'null'], additionalProperties: true },
    error: { type: ['object', 'null'], additionalProperties: true },
  },
};

const ACTION_ANN = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const READ_ANN = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

function qs(params) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

function inputMeta(input) {
  return {
    filename: input.filename,
    bytes: input.bytes,
    source: input.source,
    ...(input.finalUrl ? { url: input.finalUrl } : {}),
  };
}

function baseName(name, fallback = 'media') {
  const n = String(name || fallback);
  const i = n.lastIndexOf('.');
  const stem = i > 0 ? n.slice(0, i) : n;
  return (stem || fallback).replace(/[^\w.-]+/g, '_').slice(0, 80) || fallback;
}

function parseDispositionFilename(header) {
  const raw = String(header || '');
  if (!raw) return '';
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(raw);
  if (star) {
    try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { /* fallthrough */ }
  }
  const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i.exec(raw);
  const value = plain ? String(plain[1] || plain[2] || '').trim() : '';
  if (!value) return '';
  try { return decodeURIComponent(value); } catch { return value; }
}

function ensureJsonOk(res, fallback = '上游处理失败') {
  if (!res.json || typeof res.json !== 'object') {
    throw new ToolError('UPSTREAM_ERROR', '上游返回格式异常（非 JSON）');
  }
  if (res.json.ok === false) {
    throw new ToolError('UPSTREAM_ERROR', String(res.json.message || res.json.error || fallback).slice(0, 300));
  }
  return res.json;
}

function audioMime(to, contentType) {
  const ct = String(contentType || '').split(';')[0].trim();
  return AUDIO_MIMES[to] || ct || 'application/octet-stream';
}

function audioMetadata(res, to) {
  const h = res.headers || {};
  return {
    format: h['x-audio-format'] || to,
    bitrate: h['x-audio-bitrate'] || (to === 'wav' || to === 'flac' ? 'lossless' : null),
    mode: h['x-audio-mode'] || null,
    parts: Number(h['x-audio-parts'] || 1),
    input_bytes: Number(h['x-audio-input-bytes'] || 0),
    output_bytes: Number(h['x-audio-output-bytes'] || res.buffer.length),
    input_duration: Number(h['x-audio-input-duration'] || 0),
    duration: Number(h['x-audio-duration'] || 0),
    elapsed_ms: Number(h['x-audio-elapsed-ms'] || 0),
  };
}

function audioOutName(res, input, to) {
  const fromUpstream = parseDispositionFilename(res.headers?.['content-disposition']);
  if (fromUpstream) return fromUpstream;
  return `${baseName(input.filename, 'audio')}.${to}`;
}

function normalizeJob(job) {
  if (!job || typeof job !== 'object') return null;
  return {
    job_id: String(job.id || ''),
    type: job.type || null,
    status: job.status || null,
    progress: Number(job.progress || 0),
    cancel_requested: !!job.cancelRequested,
    queue_position: Number(job.queuePosition || 0),
    queue_length: Number(job.queueLength || 0),
    running: job.running ?? null,
    max_concurrency: job.maxConcurrency ?? null,
    max_queue: job.maxQueue ?? null,
    per_identity_limit: job.perIdentityLimit ?? null,
    input_bytes: Number(job.inputBytes || 0),
    input_duration: Number(job.inputDuration || 0),
    expected_parts: Number(job.expectedParts || 0),
    received_parts: Number(job.receivedParts || 0),
    part_bytes: Number(job.partBytes || 0),
    created_at: job.createdAt || null,
    started_at: job.startedAt || null,
    finished_at: job.finishedAt || null,
    expires_at: job.expiresAt || null,
    result: job.result ? {
      out_name: job.result.outName || null,
      mime: job.result.mime || null,
      format: job.result.format || null,
      output_bytes: Number(job.result.outputBytes || 0),
      input_bytes: Number(job.result.inputBytes || 0),
      input_duration: Number(job.result.inputDuration || 0),
      duration: Number(job.result.duration || 0),
      elapsed_ms: Number(job.result.elapsedMs || 0),
      width: Number(job.result.width || 0),
      height: Number(job.result.height || 0),
      meta: job.result.meta || {},
    } : null,
    error: job.error ? { code: job.error.code || null, message: job.error.message || '' } : null,
  };
}

function jobIdZod() {
  return z.string().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/, 'job_id 只能包含字母、数字、下划线和连字符');
}

// ==================== 音频（同步） ====================

const audioOptionProps = {
  to: { type: 'string', enum: AUDIO_FORMATS, default: 'mp3', description: '输出格式：mp3 / wav / m4a / flac / ogg / aac' },
  bitrate: { type: 'integer', enum: BITRATES, default: 128, description: '码率 kbps（64/96/128/192/256/320）；wav/flac 无损忽略' },
  start: { type: 'number', minimum: 0, description: '可选裁剪开始秒数' },
  end: { type: 'number', minimum: 0, description: '可选裁剪结束秒数（必须大于 start）' },
};
const audioOptionShape = {
  to: z.enum(AUDIO_FORMATS).optional(),
  bitrate: bitrateZod.optional(),
  start: z.number().min(0).optional(),
  end: z.number().min(0).optional(),
};

function buildAudioPath(prefix, args, filename, extra = {}) {
  const to = args.to || 'mp3';
  const bitrate = args.bitrate ?? 128;
  const params = {
    filename,
    to,
    ...(to === 'wav' || to === 'flac' ? {} : { bitrate }),
    ...(args.start !== undefined ? { start: args.start } : {}),
    ...(args.end !== undefined ? { end: args.end } : {}),
    ...extra,
  };
  return { path: `${prefix}${qs(params)}`, to, bitrate };
}

function makeAudioResult(toolName, res, input, to, options, output) {
  const meta = audioMetadata(res, to);
  return {
    tool: toolName,
    input: inputMeta(input),
    options,
    ...meta,
    output,
  };
}

export const convertAudioTool = {
  name: 'convert_audio',
  title: '音频格式转换与裁剪',
  description: 'MP3 / WAV / M4A / FLAC / OGG / AAC 互转，支持裁剪片段（start/end 秒）、码率 64–320kbps。输入支持公网/OSS URL 或 Base64（单文件 ≤50MB，时长 ≤15 分钟）；返回音频产物（TTL）。同步接口，消耗 1 次音频/视频共用日额度（audio 能力）。',
  inputSchema: {
    type: 'object',
    properties: { file: fileJson, ...audioOptionProps },
    required: ['file'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      tool: { type: 'string' },
      input: { type: 'object', additionalProperties: true },
      options: { type: 'object', additionalProperties: true },
      output: fileOutput,
    },
  },
  zodSchema: z.object({ file: fileZod, ...audioOptionShape }).strict()
    .refine((v) => !(v.start !== undefined && v.end !== undefined && v.end <= v.start), {
      message: 'end 必须大于 start',
      path: ['end'],
    }),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const input = await ctx.resolveFile(args.file, MAX_AUDIO_BYTES, 'mp3');
    const { path, to, bitrate } = buildAudioPath('/audio/v1/convert', args, input.filename);
    const res = await ctx.api.request('audio', path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: input.buffer,
      timeoutMs: 90_000,
    });
    const output = ctx.deliver(res.buffer, { mime: audioMime(to, res.contentType), filename: audioOutName(res, input, to) });
    return makeAudioResult('convert_audio', res, input, to, {
      to,
      bitrate: to === 'wav' || to === 'flac' ? 'lossless' : bitrate,
      start: args.start ?? null,
      end: args.end ?? null,
    }, output);
  },
};

export const mergeAudioTool = {
  name: 'merge_audio',
  title: '合并多段音频',
  description: '按顺序合并 2–6 个音频文件（MP3/WAV/M4A/FLAC/OGG/AAC 等），统一重采样后编码输出；总大小 ≤50MB、合并后总时长 ≤15 分钟。输入支持公网/OSS URL 或 Base64；返回音频产物（TTL）。同步接口，消耗 1 次音频/视频共用日额度（audio 能力）。',
  inputSchema: {
    type: 'object',
    properties: {
      files: {
        type: 'array',
        minItems: 2,
        maxItems: 6,
        items: fileJson,
        description: '要按顺序合并的 2–6 个音频文件（总大小 ≤50MB）',
      },
      to: audioOptionProps.to,
      bitrate: audioOptionProps.bitrate,
    },
    required: ['files'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      tool: { type: 'string' },
      inputs: { type: 'array', items: { type: 'object', additionalProperties: true } },
      options: { type: 'object', additionalProperties: true },
      output: fileOutput,
    },
  },
  zodSchema: z.object({
    files: z.array(fileZod).min(2).max(6),
    to: z.enum(AUDIO_FORMATS).optional(),
    bitrate: bitrateZod.optional(),
  }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const inputs = [];
    let total = 0;
    for (const f of args.files) {
      const resolved = await ctx.resolveFile(f, MAX_AUDIO_BYTES, 'mp3');
      total += resolved.bytes;
      if (total > MAX_AUDIO_BYTES) {
        throw new ToolError('PAYLOAD_TOO_LARGE', '合并音频总大小超过 50MB 上限');
      }
      inputs.push(resolved);
    }
    const manifest = inputs.map((x) => ({ name: x.filename, size: x.bytes }));
    const body = Buffer.concat(inputs.map((x) => x.buffer));
    const { path, to, bitrate } = buildAudioPath('/audio/v1/merge', args, 'merged');
    const res = await ctx.api.request('audio', path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Audio-Merge-Manifest': Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64'),
      },
      body,
      timeoutMs: 150_000,
    });
    const mime = audioMime(to, res.contentType);
    const filename = audioOutName(res, { filename: 'merged' }, to);
    const output = ctx.deliver(res.buffer, { mime, filename });
    return {
      tool: 'merge_audio',
      inputs: inputs.map(inputMeta),
      options: { to, bitrate: to === 'wav' || to === 'flac' ? 'lossless' : bitrate, parts: inputs.length },
      ...audioMetadata(res, to),
      output,
    };
  },
};

export const extractAudioTool = {
  name: 'extract_audio',
  title: '视频转音频（提取音轨）',
  description: '从 MP4/MOV/WebM/MKV/AVI/M4V/FLV/WMV 等视频提取音频为 MP3/WAV/M4A/FLAC/OGG/AAC，可选裁剪 start/end 秒与码率。输入支持公网/OSS URL 或 Base64（视频 ≤100MB、时长 ≤5 分钟）；返回音频产物（TTL）。同步接口，消耗 1 次音频/视频共用日额度（audio 能力）。',
  inputSchema: {
    type: 'object',
    properties: {
      file: { ...fileJson, description: '输入视频文件（公网/OSS URL 或 Base64）' },
      ...audioOptionProps,
    },
    required: ['file'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      tool: { type: 'string' },
      input: { type: 'object', additionalProperties: true },
      options: { type: 'object', additionalProperties: true },
      output: fileOutput,
    },
  },
  zodSchema: z.object({ file: fileZod, ...audioOptionShape }).strict()
    .refine((v) => !(v.start !== undefined && v.end !== undefined && v.end <= v.start), {
      message: 'end 必须大于 start',
      path: ['end'],
    }),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const input = await ctx.resolveFile(args.file, MAX_VIDEO_EXTRACT_BYTES, 'mp4');
    const { path, to, bitrate } = buildAudioPath('/audio/v1/extract', args, input.filename);
    const res = await ctx.api.request('audio', path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: input.buffer,
      timeoutMs: 180_000,
    });
    const output = ctx.deliver(res.buffer, { mime: audioMime(to, res.contentType), filename: audioOutName(res, input, to) });
    return makeAudioResult('extract_audio', res, input, to, {
      to,
      bitrate: to === 'wav' || to === 'flac' ? 'lossless' : bitrate,
      start: args.start ?? null,
      end: args.end ?? null,
    }, output);
  },
};

// ==================== 视频异步任务 ====================

const videoOptionProps = {
  target_mb: { type: 'number', minimum: 0.5, maximum: 200, description: 'compress：目标体积 MB（0.5–200，默认 10）' },
  resolution: { type: 'string', enum: RESOLUTIONS, description: '分辨率上限：original（默认）/1080p/720p/480p' },
  quality: { type: 'string', enum: QUALITIES, description: '画质档位：high/standard（默认）/small' },
  format: { type: 'string', enum: VIDEO_FORMATS, description: 'convert：输出格式 mp4（默认）/webm/mov/mkv' },
  start: { type: 'number', minimum: 0, description: 'trim/gif：开始秒数' },
  end: { type: 'number', minimum: 0, description: 'trim/gif：结束秒数（必须大于 start）' },
  width: { type: 'integer', description: 'gif：240/320/480（默认 320）；frames grid：320/480/640（默认 480）；frames multi：320/480/640（默认 640）' },
  fps: { type: 'integer', enum: GIF_FPS, description: 'gif：帧率 5/10/15（默认 10）' },
  aspect: { type: 'string', enum: ASPECTS, description: 'resize：画面比例 original（默认）/16:9/9:16/1:1/4:3/3:4' },
  resize_mode: { type: 'string', enum: RESIZE_MODES, description: 'resize：crop（裁剪铺满，默认）/pad（留黑边）' },
  opacity: { type: 'number', minimum: 0.1, maximum: 1, description: 'watermark：不透明度 0.1–1（默认 0.8）' },
  position: { type: 'string', enum: POSITIONS, description: 'watermark/mosaic：九宫格位置，默认 br（水印）/c（遮挡）' },
  size: { type: 'string', enum: WATERMARK_SIZES, description: 'watermark/mosaic：small/medium（默认）/large' },
  text: { type: 'string', minLength: 1, maxLength: 60, description: 'watermark：文字水印内容（≤60 字符；图片水印请用 submit_video_parts_job）' },
  color: { type: 'string', enum: WATERMARK_COLORS, description: 'watermark：文字颜色 white（默认）/black' },
  frame_mode: { type: 'string', enum: FRAME_MODES, description: 'frames：single（默认）/grid/multi' },
  image_format: { type: 'string', enum: FRAME_FORMATS, description: 'frames：输出图片格式 jpg（默认）/png' },
  time: { type: 'number', minimum: 0, description: 'frames single：截图时间秒数（省略取视频中点）' },
  count: { type: 'integer', enum: FRAME_COUNTS, description: 'frames grid：宫格数量 4/6/9（默认 9）' },
  times: { type: 'array', items: { type: 'number', minimum: 0 }, minItems: 1, maxItems: 9, description: 'frames multi：截图时间点数组（秒，最多 9 个，自动排序去重）' },
  speed: { type: 'number', minimum: 0.25, maximum: 4, description: 'speed：倍速 0.25–4（默认 1）' },
  op: { type: 'string', enum: ROTATE_OPS, description: 'rotate：cw90（默认）/ccw90/180/hflip/vflip' },
  style: { type: 'string', enum: MOSAIC_STYLES, description: 'mosaic：mosaic（默认）/blur' },
  preset: { type: 'string', enum: COLOR_PRESETS, description: 'filter：warm（默认）/cool/vivid/mono/film/bright' },
  strength: { type: 'number', minimum: 0.1, maximum: 1, description: 'filter：强度 0.1–1（默认 0.7）' },
};

const videoOptionShape = {
  target_mb: z.number().min(0.5).max(200).optional(),
  resolution: z.enum(RESOLUTIONS).optional(),
  quality: z.enum(QUALITIES).optional(),
  format: z.enum(VIDEO_FORMATS).optional(),
  start: z.number().min(0).optional(),
  end: z.number().min(0).optional(),
  width: z.number().int().optional(),
  fps: z.union(GIF_FPS.map((n) => z.literal(n))).optional(),
  aspect: z.enum(ASPECTS).optional(),
  resize_mode: z.enum(RESIZE_MODES).optional(),
  opacity: z.number().min(0.1).max(1).optional(),
  position: z.enum(POSITIONS).optional(),
  size: z.enum(WATERMARK_SIZES).optional(),
  text: z.string().min(1).max(60).optional(),
  color: z.enum(WATERMARK_COLORS).optional(),
  frame_mode: z.enum(FRAME_MODES).optional(),
  image_format: z.enum(FRAME_FORMATS).optional(),
  time: z.number().min(0).optional(),
  count: z.union(FRAME_COUNTS.map((n) => z.literal(n))).optional(),
  times: z.array(z.number().min(0)).min(1).max(9).optional(),
  speed: z.number().min(0.25).max(4).optional(),
  op: z.enum(ROTATE_OPS).optional(),
  style: z.enum(MOSAIC_STYLES).optional(),
  preset: z.enum(COLOR_PRESETS).optional(),
  strength: z.number().min(0.1).max(1).optional(),
};

function validateSingleVideoArgs(v) {
  const type = v.type;
  if (type === 'compress') {
    const mb = v.target_mb ?? 10;
    if (!(mb >= 0.5 && mb <= 200)) return '目标大小需为 0.5–200 MB 的数字';
    return '';
  }
  if (type === 'trim') {
    if (v.start === undefined && v.end === undefined) return 'trim 需要提供 start 或 end';
    if (v.start !== undefined && v.end !== undefined && v.end <= v.start) return 'end 必须大于 start';
    return '';
  }
  if (type === 'gif') {
    if (v.start !== undefined && v.end !== undefined) {
      if (v.end <= v.start) return 'end 必须大于 start';
      if (v.end - v.start > 15) return 'GIF 片段最长 15 秒，请缩短起止区间';
    }
    const s = v.start ?? 0;
    if (v.end !== undefined && v.end - s > 15) return 'GIF 片段最长 15 秒，请缩短起止区间';
    const w = v.width ?? 320;
    if (!GIF_WIDTHS.includes(w)) return 'GIF 宽度仅支持 240 / 320 / 480';
    return '';
  }
  if (type === 'frames') {
    const mode = v.frame_mode || 'single';
    if (mode === 'grid') {
      const w = v.width ?? 480;
      if (!FRAME_WIDTHS.includes(w)) return '宫格单元宽度仅支持 320 / 480 / 640';
    } else if (mode === 'multi') {
      const w = v.width ?? 640;
      if (!FRAME_WIDTHS.includes(w)) return '多帧导出宽度仅支持 320 / 480 / 640';
      if (!Array.isArray(v.times) || v.times.length === 0) return 'frames multi 需要提供 times（1–9 个秒数时间点）';
    }
    return '';
  }
  if (type === 'watermark') {
    if (!v.text || !v.text.trim()) return '文字水印需要提供 text';
    if (Array.from(v.text.trim()).length > 60) return '水印文字最多 60 个字符';
    return '';
  }
  if (type === 'speed' && v.speed !== undefined && (v.speed < 0.25 || v.speed > 4)) {
    return '倍速需为 0.25–4 的数字';
  }
  return '';
}

function buildSingleVideoParams(v) {
  const type = v.type;
  const params = {};
  const str = (x) => (x === undefined || x === null ? undefined : String(x));
  if (type === 'compress') {
    params.targetMb = str(v.target_mb ?? 10);
    params.resolution = v.resolution || 'original';
  } else if (type === 'trim') {
    if (v.start !== undefined) params.start = str(v.start);
    if (v.end !== undefined) params.end = str(v.end);
  } else if (type === 'convert') {
    params.format = v.format || 'mp4';
    params.quality = v.quality || 'standard';
    params.resolution = v.resolution || 'original';
  } else if (type === 'gif') {
    if (v.start !== undefined) params.start = str(v.start);
    if (v.end !== undefined) params.end = str(v.end);
    params.width = str(v.width ?? 320);
    params.fps = str(v.fps ?? 10);
  } else if (type === 'resize') {
    params.aspect = v.aspect || 'original';
    params.mode = v.resize_mode || 'crop';
    params.quality = v.quality || 'standard';
    params.resolution = v.resolution || 'original';
  } else if (type === 'watermark') {
    params.kind = 'text';
    params.position = v.position || 'br';
    params.size = v.size || 'medium';
    params.opacity = str(v.opacity ?? 0.8);
    params.text = String(v.text || '').trim();
    params.color = v.color || 'white';
  } else if (type === 'frames') {
    const mode = v.frame_mode || 'single';
    params.mode = mode;
    params.imageFormat = v.image_format || 'jpg';
    if (mode === 'single') {
      if (v.time !== undefined) params.time = str(v.time);
    } else if (mode === 'grid') {
      params.count = str(v.count ?? 9);
      params.width = str(v.width ?? 480);
    } else {
      const times = Array.from(new Set(v.times.map((n) => Math.round(Number(n) * 1000) / 1000))).sort((a, b) => a - b);
      params.times = times.join(',');
      params.width = str(v.width ?? 640);
    }
  } else if (type === 'speed') {
    params.speed = str(v.speed ?? 1);
  } else if (type === 'rotate') {
    params.op = v.op || 'cw90';
  } else if (type === 'mosaic') {
    params.style = v.style || 'mosaic';
    params.position = v.position || 'c';
    params.size = v.size || 'medium';
  } else if (type === 'filter') {
    params.preset = v.preset || 'warm';
    params.strength = str(v.strength ?? 0.7);
  }
  return params;
}

export const submitVideoJobTool = {
  name: 'submit_video_job',
  title: '提交单文件视频处理任务（异步）',
  description: '异步提交单输入视频任务（单文件 ≤200MB、≤10 分钟）：compress 压缩 / trim 裁剪 / convert 格式转换 / gif 转 GIF（≤15秒）/ resize 改尺寸 / watermark 文字水印 / frames 取帧（单帧/宫格/多时间点 ZIP）/ speed 变速 / rotate 旋转翻转 / mosaic 局部遮挡 / filter 调色。返回 job_id 后需用 get_job 轮询；成功后用 download_job_result 取产物。提交消耗 1 次音频/视频共用日额度（audio 能力），并发/队列上限由上游控制（默认并发 2、队列 20、单身份 1 个进行中任务）。',
  inputSchema: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: SINGLE_JOB_TYPES, description: '任务类型' },
      file: { ...fileJson, description: '输入视频文件（单文件 ≤200MB、≤10 分钟；大视频建议用公网/OSS URL）' },
      ...videoOptionProps,
    },
    required: ['type', 'file'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      tool: { type: 'string' },
      input: { type: 'object', additionalProperties: true },
      job: jobJson,
    },
  },
  zodSchema: z.object({
    type: z.enum(SINGLE_JOB_TYPES),
    file: fileZod,
    ...videoOptionShape,
  }).strict().superRefine((v, ctx) => {
    const msg = validateSingleVideoArgs(v);
    if (msg) ctx.addIssue({ code: z.ZodIssueCode.custom, message: msg, path: ['type'] });
  }),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const input = await ctx.resolveFile(args.file, MAX_VIDEO_JOB_BYTES, 'mp4');
    const params = { type: args.type, filename: input.filename, ...buildSingleVideoParams(args) };
    const path = `/video/v1/jobs${qs(params)}`;
    const res = await ctx.api.request('audio', path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: input.buffer,
      timeoutMs: 180_000,
    });
    const data = ensureJsonOk(res, '视频任务提交失败');
    const job = normalizeJob(data.job);
    if (!job?.job_id) throw new ToolError('UPSTREAM_ERROR', '上游未返回任务 ID');
    return {
      tool: 'submit_video_job',
      input: inputMeta(input),
      options: { type: args.type, params },
      job,
      next: { poll: 'get_job', download: 'download_job_result', cancel: 'cancel_job' },
    };
  },
};

function detectSubtitleFormat(buffer) {
  if (!buffer || !buffer.length) return '';
  if (buffer.includes(0)) return '';
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  if (!text.trim()) return '';
  if (/^WEBVTT\b/im.test(text)) return 'vtt';
  if (/^\[Script Info\]/im.test(text) || /^Dialogue\s*:/im.test(text)) {
    return /^Dialogue\s*:/im.test(text) ? 'ass' : '';
  }
  if (/\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}/m.test(text)) return 'srt';
  return '';
}

function parseOpacity(v) {
  const n = v ?? 0.8;
  if (!Number.isFinite(n) || n < 0.1 || n > 1) throw new ToolError('INVALID_PARAM', 'opacity 需为 0.1–1 的数字');
  return n;
}

export const submitVideoPartsJobTool = {
  name: 'submit_video_parts_job',
  title: '提交多文件视频处理任务（异步：合并/图片水印/字幕烧录）',
  description: '异步提交分段上传型任务并自动完成「创建任务 → 逐段 PUT → commit」：merge 按顺序合并 2–10 段视频（总时长 ≤10 分钟）/ watermark 图片水印（files=[视频, PNG/JPG/WebP 水印图 ≤5MB]）/ subtitle 字幕烧录（files=[视频, SRT/VTT/ASS/SSA 字幕 ≤2MB]）。单段视频 ≤200MB，总上传 ≤400MB。返回 job_id 后用 get_job 轮询，成功后 download_job_result 取产物；只消耗 1 次音频/视频共用日额度（audio 能力）。',
  inputSchema: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: PARTS_JOB_TYPES, description: 'merge / watermark（图片水印） / subtitle（字幕烧录）' },
      files: { type: 'array', minItems: 2, maxItems: MAX_PARTS, items: fileJson, description: 'merge：2–10 个视频（按顺序）；watermark：第 1 个视频 + 第 2 个水印图片；subtitle：第 1 个视频 + 第 2 个字幕文件' },
      resolution: { type: 'string', enum: RESOLUTIONS, description: 'merge：分辨率上限 original（默认）/1080p/720p/480p' },
      quality: { type: 'string', enum: QUALITIES, description: 'merge：画质档位 high/standard（默认）/small' },
      position: { type: 'string', enum: PARTS_POSITIONS, description: 'watermark：九宫格位置，默认 br；subtitle：仅支持 bottom（默认）/top' },
      size: { type: 'string', enum: SUBTITLE_SIZES, description: 'watermark：small/medium（默认）/large；subtitle：small/medium（默认）/large' },
      opacity: { type: 'number', minimum: 0.1, maximum: 1, description: 'watermark：不透明度 0.1–1（默认 0.8）' },
    },
    required: ['type', 'files'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      tool: { type: 'string' },
      inputs: { type: 'array', items: { type: 'object', additionalProperties: true } },
      job: jobJson,
    },
  },
  zodSchema: z.object({
    type: z.enum(PARTS_JOB_TYPES),
    files: z.array(fileZod).min(2).max(MAX_PARTS),
    resolution: z.enum(RESOLUTIONS).optional(),
    quality: z.enum(QUALITIES).optional(),
    position: z.enum(PARTS_POSITIONS).optional(),
    size: z.enum(SUBTITLE_SIZES).optional(),
    opacity: z.number().min(0.1).max(1).optional(),
  }).strict().superRefine((v, ctx) => {
    if (v.type === 'merge') {
      if (v.files.length < 2 || v.files.length > MAX_PARTS) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `视频合并需要 2–${MAX_PARTS} 段视频`, path: ['files'] });
      }
    } else if (v.files.length !== 2) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${v.type === 'watermark' ? '图片水印' : '字幕烧录'}需要恰好 2 个文件`, path: ['files'] });
    }
    if (v.type === 'watermark' && v.position && !POSITIONS.includes(v.position)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '水印位置仅支持九宫格 tl/tc/tr/ml/c/mr/bl/bc/br', path: ['position'] });
    }
    if (v.type === 'subtitle' && v.position && !SUBTITLE_POSITIONS.includes(v.position)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '字幕位置仅支持 bottom 或 top', path: ['position'] });
    }
  }),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const type = args.type;
    const inputs = [];
    if (type === 'merge') {
      let total = 0;
      for (const f of args.files) {
        const resolved = await ctx.resolveFile(f, MAX_VIDEO_JOB_BYTES, 'mp4');
        total += resolved.bytes;
        if (total > MAX_VIDEO_PARTS_TOTAL_BYTES) {
          throw new ToolError('PAYLOAD_TOO_LARGE', '分段总大小超过 400MB 上限');
        }
        inputs.push(resolved);
      }
    } else {
      const video = await ctx.resolveFile(args.files[0], MAX_VIDEO_JOB_BYTES, 'mp4');
      inputs.push(video);
      if (type === 'watermark') {
        const logo = await ctx.resolveFile(args.files[1], MAX_LOGO_BYTES, 'png');
        const kind = sniffBuffer(logo.buffer);
        if (!['png', 'jpg', 'webp'].includes(kind.ext)) {
          throw new ToolError('INVALID_PARAM', '水印图片仅支持 PNG / JPG / WebP');
        }
        inputs.push(logo);
      } else {
        const sub = await ctx.resolveFile(args.files[1], MAX_SUBTITLE_BYTES, 'srt');
        if (!detectSubtitleFormat(sub.buffer)) {
          throw new ToolError('INVALID_PARAM', '字幕文件仅支持 SRT / VTT / ASS / SSA，且需包含有效时间轴');
        }
        inputs.push(sub);
      }
    }

    const params = { type, filename: inputs[0].filename, parts: inputs.length };
    if (type === 'merge') {
      params.resolution = args.resolution || 'original';
      params.quality = args.quality || 'standard';
    } else if (type === 'watermark') {
      params.kind = 'image';
      params.position = args.position || 'br';
      params.size = args.size || 'medium';
      params.opacity = String(parseOpacity(args.opacity));
    } else {
      params.position = args.position || 'bottom';
      params.size = args.size || 'medium';
    }

    const createRes = await ctx.api.request('audio', `/video/v1/jobs${qs(params)}`, {
      method: 'POST',
      timeoutMs: 60_000,
    });
    const created = ensureJsonOk(createRes, '视频任务创建失败');
    const jobId = String(created.job?.id || '');
    if (!jobId) throw new ToolError('UPSTREAM_ERROR', '上游未返回任务 ID');

    const cancelOnFailure = async () => {
      try {
        await ctx.api.request('audio', `/video/v1/jobs/${encodeURIComponent(jobId)}/cancel`, {
          method: 'POST',
          skipPreflight: true,
          timeoutMs: 15_000,
        });
      } catch { /* 尽力释放单身份名额，不影响主错误 */ }
    };

    try {
      for (let i = 0; i < inputs.length; i++) {
        await ctx.api.request('audio', `/video/v1/jobs/${encodeURIComponent(jobId)}/parts/${i}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: inputs[i].buffer,
          skipPreflight: true,
          timeoutMs: 300_000,
        });
      }
      const commitRes = await ctx.api.request('audio', `/video/v1/jobs/${encodeURIComponent(jobId)}/commit`, {
        method: 'POST',
        skipPreflight: true,
        timeoutMs: 300_000,
      });
      const committed = ensureJsonOk(commitRes, '视频任务提交处理失败');
      const job = normalizeJob(committed.job || created.job);
      return {
        tool: 'submit_video_parts_job',
        inputs: inputs.map(inputMeta),
        options: {
          type,
          parts: inputs.length,
          ...(type === 'merge' ? { resolution: params.resolution, quality: params.quality } : {}),
          ...(type === 'watermark' ? { kind: 'image', position: params.position, size: params.size, opacity: Number(params.opacity) } : {}),
          ...(type === 'subtitle' ? { position: params.position, size: params.size } : {}),
        },
        job,
        next: { poll: 'get_job', download: 'download_job_result', cancel: 'cancel_job' },
      };
    } catch (err) {
      await cancelOnFailure();
      throw err;
    }
  },
};

export const getJobTool = {
  name: 'get_job',
  title: '查询视频任务状态',
  description: '按 job_id 查询异步视频任务状态（uploading/queued/running/succeeded/failed/canceled/expired）、进度、队列位置、结果元数据与错误。只读不消耗额度；成功后请调用 download_job_result 取产物（结果默认保留 1 小时，以 expires_at 为准）。',
  inputSchema: {
    type: 'object',
    properties: {
      job_id: { type: 'string', description: 'submit_video_job / submit_video_parts_job 返回的 job_id' },
    },
    required: ['job_id'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      tool: { type: 'string' },
      job: jobJson,
    },
  },
  zodSchema: z.object({ job_id: jobIdZod() }).strict(),
  annotations: READ_ANN,
  async handler(args, ctx) {
    const res = await ctx.api.request('audio', `/video/v1/jobs/${encodeURIComponent(args.job_id)}`, {
      method: 'GET',
      timeoutMs: 30_000,
    });
    const data = ensureJsonOk(res, '查询任务失败');
    const job = normalizeJob(data.job);
    if (!job) throw new ToolError('UPSTREAM_ERROR', '上游未返回任务信息');
    return { tool: 'get_job', job };
  },
};

export const downloadJobResultTool = {
  name: 'download_job_result',
  title: '下载视频任务结果（TTL 产物）',
  description: '下载已成功（status=succeeded）的视频任务产物并存入本 MCP 的 TTL 产物存储：HTTP 模式返回签名下载链接，stdio 模式返回本地 file_path（小文件附带 Base64）。不消耗额度；任务未完成/失败/过期分别返回对应错误；产物有 expires_at（与任务结果上游 TTL 及本地产物 TTL 相关）。',
  inputSchema: {
    type: 'object',
    properties: {
      job_id: { type: 'string', description: '已成功的任务 ID' },
    },
    required: ['job_id'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      tool: { type: 'string' },
      job_id: { type: 'string' },
      format: { type: 'string' },
      output: fileOutput,
    },
  },
  zodSchema: z.object({ job_id: jobIdZod() }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const res = await ctx.api.request('audio', `/video/v1/jobs/${encodeURIComponent(args.job_id)}/result`, {
      method: 'GET',
      timeoutMs: 300_000,
    });
    const h = res.headers || {};
    const format = h['x-video-format'] || '';
    const fromDisposition = parseDispositionFilename(h['content-disposition']);
    const filename = fromDisposition || `video-job-${args.job_id}${format ? `.${format}` : '.mp4'}`;
    const mime = String(res.contentType || '').split(';')[0].trim() || (format === 'gif' ? 'image/gif' : format === 'zip' ? 'application/zip' : 'application/octet-stream');
    const output = ctx.deliver(res.buffer, { mime, filename });
    return {
      tool: 'download_job_result',
      job_id: args.job_id,
      format: format || null,
      input_bytes: Number(h['x-video-input-bytes'] || 0),
      output_bytes: Number(h['x-video-output-bytes'] || res.buffer.length),
      duration: Number(h['x-video-duration'] || 0),
      elapsed_ms: Number(h['x-video-elapsed-ms'] || 0),
      output,
    };
  },
};

export const cancelJobTool = {
  name: 'cancel_job',
  title: '取消视频任务',
  description: '取消排队中、上传中或运行中的视频任务并释放单身份任务名额；已成功/已失败/已取消的任务无法取消（返回错误）。取消后该任务已消耗的提交额度不返还（门卫仅在任务创建被上游拒单时自动返还）。',
  inputSchema: {
    type: 'object',
    properties: {
      job_id: { type: 'string', description: '要取消的任务 ID' },
    },
    required: ['job_id'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      tool: { type: 'string' },
      job: jobJson,
    },
  },
  zodSchema: z.object({ job_id: jobIdZod() }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const res = await ctx.api.request('audio', `/video/v1/jobs/${encodeURIComponent(args.job_id)}/cancel`, {
      method: 'POST',
      timeoutMs: 30_000,
    });
    const data = ensureJsonOk(res, '取消任务失败');
    const job = normalizeJob(data.job);
    if (!job) throw new ToolError('UPSTREAM_ERROR', '上游未返回任务信息');
    return { tool: 'cancel_job', job };
  },
};

export const getQuotaTool = {
  name: 'get_quota',
  title: '查询音频/视频额度与共享额度包',
  description: '只读查询当前身份在音频/视频共用能力（audio）的当日已用、剩余额度、账号档位与共享额度包余额。音频转换/合并/视频转音频与视频异步任务共用该额度；不消耗额度。',
  inputSchema: {
    type: 'object',
    properties: {
      capability: { type: 'string', enum: ['audio'], default: 'audio', description: '能力键，当前固定 audio（音频与视频任务共用）' },
    },
  },
  outputSchema: { type: 'object', additionalProperties: true },
  zodSchema: z.object({ capability: z.enum(['audio']).optional() }).strict(),
  annotations: READ_ANN,
  async handler(args, ctx) {
    const cap = args.capability || 'audio';
    const q = await ctx.api.quota(cap);
    return {
      capability: cap,
      identity: q.identity,
      tier: q.tier,
      used: q.used,
      limit: q.limit,
      remaining: q.remaining,
      quotaPack: q.quotaPack || null,
      packConfig: q.packConfig || null,
      resetAt: q.resetAt || null,
    };
  },
};

export const TOOLS = [
  convertAudioTool,
  mergeAudioTool,
  extractAudioTool,
  submitVideoJobTool,
  submitVideoPartsJobTool,
  getJobTool,
  downloadJobResultTool,
  cancelJobTool,
  getQuotaTool,
];
export const TOOL_COUNT = TOOLS.length;
