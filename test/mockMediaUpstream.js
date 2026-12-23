// 测试用 mock 媒体上游（02 audio gate + /audio/v1/* + /video/v1/jobs*）。只做离线契约校验。
import http from 'node:http';

export const AUDIO_BYTES = Buffer.from('ID3' + 'mock-audio-payload-'.repeat(8));
export const VIDEO_BYTES = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypmp42mock-video-payload')]);
export const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);

const AUDIO_MIME = { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', flac: 'audio/flac', ogg: 'audio/ogg', aac: 'audio/aac' };

function baseName(name) {
  const n = String(name || 'media');
  const i = n.lastIndexOf('.');
  return i > 0 ? n.slice(0, i) : n;
}

export async function startMockMediaUpstream(opts = {}) {
  const state = {
    requests: [],
    quotaCalls: 0,
    processingCalls: 0,
    uploadCalls: 0,
    validTokens: opts.validTokens || ['good-token'],
    fail: null,
    jobs: new Map(),
    uploads: new Map(),
    nextJob: 1,
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://127.0.0.1');
      const auth = String(req.headers.authorization || '');
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      const tokenValid = state.validTokens.includes(token);
      const query = Object.fromEntries(url.searchParams.entries());
      state.requests.push({
        method: req.method,
        path: url.pathname,
        query,
        headers: { ...req.headers },
        body,
        tokenValid,
      });

      const json = (status, obj, headers = {}) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
        res.end(JSON.stringify(obj));
      };
      const binary = (status, mime, buf, headers = {}) => {
        res.writeHead(status, { 'Content-Type': mime, 'Content-Length': String(buf.length), ...headers });
        res.end(buf);
      };
      const isQuota = req.method === 'GET' && url.pathname === '/api/audio-gate/quota';
      if (isQuota) {
        state.quotaCalls += 1;
        if (tokenValid) {
          return json(200, {
            success: true,
            identity: 'u',
            tier: 'free',
            used: 1,
            limit: 20,
            remaining: 19,
            quotaPack: { remaining: 7, packCalls: 50, bought: 50, maxPacks: 100 },
            packConfig: { credits: 1000, calls: 50, maxPacks: 100 },
            resetAt: '2026-12-24T00:00:00.000Z',
          });
        }
        return json(200, { success: true, identity: 'ip', tier: 'guest', used: 1, limit: 3, remaining: 2 });
      }
      const isProcessing = (req.method === 'POST' || req.method === 'PUT') && /^\/(audio\/v1|video\/v1\/jobs)/.test(url.pathname);
      if (isProcessing) state.processingCalls += 1;
      if (state.fail && (!state.fail.match || url.pathname.includes(state.fail.match))) {
        if (state.fail.raw) {
          res.writeHead(state.fail.status, { 'Content-Type': state.fail.contentType || 'text/plain; charset=utf-8' });
          return res.end(state.fail.raw);
        }
        return json(state.fail.status, state.fail.body);
      }

      // ==================== 音频 ====================
      if (req.method === 'POST' && ['/audio/v1/convert', '/audio/v1/merge', '/audio/v1/extract'].includes(url.pathname)) {
        if (!body.length) return json(400, { ok: false, error: 'EMPTY_FILE', message: '音频内容为空，请重新选择文件' });
        const to = query.to || 'mp3';
        const mode = url.pathname.endsWith('/merge') ? 'merge' : url.pathname.endsWith('/extract') ? 'extract' : 'convert';
        let parts = 1;
        if (mode === 'merge') {
          const raw = req.headers['x-audio-merge-manifest'];
          if (!raw) return json(400, { ok: false, error: 'BAD_MANIFEST', message: '缺少合并文件清单' });
          let list;
          try {
            list = JSON.parse(Buffer.from(String(raw), 'base64').toString('utf8'));
          } catch {
            return json(400, { ok: false, error: 'BAD_MANIFEST', message: '合并文件清单格式错误' });
          }
          if (!Array.isArray(list) || list.length < 2 || list.length > 6) {
            return json(400, { ok: false, error: 'BAD_MANIFEST', message: '合并音频需为 2–6 个文件' });
          }
          const total = list.reduce((acc, x) => acc + Number(x.size || 0), 0);
          if (total !== body.length) {
            return json(400, { ok: false, error: 'BAD_MANIFEST', message: '合并文件内容与清单大小不一致，请重新选择文件' });
          }
          parts = list.length;
        }
        const outName = `${baseName(query.filename || (mode === 'merge' ? 'merged' : 'audio'))}.${to}`;
        const lossless = to === 'wav' || to === 'flac';
        const bitrate = lossless ? 'lossless' : String(query.bitrate || 128);
        const start = Number(query.start || 0);
        const end = query.end !== undefined ? Number(query.end) : null;
        const duration = end !== null ? Math.max(0, end - start) : 12.5;
        return binary(200, AUDIO_MIME[to] || 'application/octet-stream', AUDIO_BYTES, {
          'Content-Disposition': `inline; filename="${encodeURIComponent(outName)}"`,
          'X-Audio-Format': to,
          'X-Audio-Mode': mode,
          'X-Audio-Bitrate': bitrate,
          'X-Audio-Parts': String(parts),
          'X-Audio-Input-Bytes': String(body.length),
          'X-Audio-Output-Bytes': String(AUDIO_BYTES.length),
          'X-Audio-Input-Duration': '12.50',
          'X-Audio-Duration': duration.toFixed(2),
          'X-Audio-Elapsed-Ms': '15',
        });
      }

      // ==================== 视频任务 ====================
      if (req.method === 'POST' && url.pathname === '/video/v1/jobs') {
        const type = query.type || '';
        const parts = Number(query.parts || 0);
        if (parts > 0) {
          const id = `job-${state.nextJob++}`;
          const job = {
            id,
            type,
            status: 'uploading',
            progress: 0,
            cancelRequested: false,
            queuePosition: 0,
            queueLength: 0,
            running: 0,
            maxConcurrency: 2,
            maxQueue: 20,
            perIdentityLimit: 1,
            inputBytes: 0,
            inputDuration: 0,
            expectedParts: parts,
            receivedParts: 0,
            partBytes: 0,
            createdAt: new Date().toISOString(),
            startedAt: null,
            finishedAt: null,
            expiresAt: null,
            result: null,
            error: null,
          };
          state.jobs.set(id, job);
          state.uploads.set(id, []);
          return json(202, {
            ok: true,
            job,
            upload: {
              expectedParts: parts,
              partUrl: `/video/v1/jobs/${id}/parts/{index}`,
              commitUrl: `/video/v1/jobs/${id}/commit`,
              maxPartBytes: 200 * 1024 * 1024,
              maxTotalBytes: 400 * 1024 * 1024,
            },
          });
        }
        const id = `job-${state.nextJob++}`;
        const job = {
          id,
          type,
          status: 'queued',
          progress: 0,
          cancelRequested: false,
          queuePosition: 1,
          queueLength: 1,
          running: 0,
          maxConcurrency: 2,
          maxQueue: 20,
          perIdentityLimit: 1,
          inputBytes: body.length,
          inputDuration: 8.25,
          expectedParts: 0,
          receivedParts: 0,
          partBytes: 0,
          createdAt: new Date().toISOString(),
          startedAt: null,
          finishedAt: null,
          expiresAt: null,
          result: null,
          error: null,
        };
        state.jobs.set(id, job);
        return json(202, { ok: true, job });
      }
      let m;
      if (req.method === 'PUT' && (m = /^\/video\/v1\/jobs\/([^/]+)\/parts\/(\d+)$/.exec(url.pathname))) {
        const id = decodeURIComponent(m[1]);
        const idx = Number(m[2]);
        const job = state.jobs.get(id);
        if (!job) return json(404, { ok: false, error: 'JOB_NOT_FOUND', message: '任务不存在或已过期' });
        if (job.status !== 'uploading') return json(409, { ok: false, error: 'JOB_NOT_UPLOADING', message: '任务已进入处理阶段，无法继续上传分段' });
        if (!body.length) return json(400, { ok: false, error: 'EMPTY_FILE', message: '上传内容为空，请重新选择文件' });
        state.uploadCalls += 1;
        const arr = state.uploads.get(id);
        arr[idx] = Buffer.from(body);
        job.receivedParts = arr.filter(Boolean).length;
        job.partBytes += body.length;
        job.inputBytes = job.partBytes;
        return json(200, {
          ok: true,
          received: body.length,
          receivedParts: job.receivedParts,
          expectedParts: job.expectedParts,
          job,
        });
      }
      if (req.method === 'POST' && (m = /^\/video\/v1\/jobs\/([^/]+)\/commit$/.exec(url.pathname))) {
        const id = decodeURIComponent(m[1]);
        const job = state.jobs.get(id);
        if (!job) return json(404, { ok: false, error: 'JOB_NOT_FOUND', message: '任务不存在或已过期' });
        if (job.status !== 'uploading') return json(409, { ok: false, error: 'JOB_NOT_UPLOADING', message: '任务已进入处理阶段，无法重复提交' });
        if (job.receivedParts !== job.expectedParts) {
          return json(400, { ok: false, error: 'PARTS_MISSING', message: `请先上传全部 ${job.expectedParts} 个文件（已收到 ${job.receivedParts} 个）` });
        }
        job.status = 'queued';
        job.queuePosition = 1;
        job.queueLength = 1;
        job.inputDuration = 10;
        return json(202, { ok: true, job });
      }
      if (req.method === 'GET' && (m = /^\/video\/v1\/jobs\/([^/]+)\/result$/.exec(url.pathname))) {
        const id = decodeURIComponent(m[1]);
        const job = state.jobs.get(id);
        if (!job) return json(404, { ok: false, error: 'JOB_NOT_FOUND', message: '任务不存在或已过期' });
        if (job.status !== 'succeeded') {
          return json(409, { ok: false, error: 'JOB_NOT_READY', message: job.status === 'failed' || job.status === 'canceled' || job.status === 'expired' ? '任务未成功，无结果可下载' : '任务尚未完成，请稍后重试' });
        }
        const r = job.result || {};
        const outName = r.outName || `${baseName(query.filename || 'video')}-out.mp4`;
        const format = r.format || 'mp4';
        const mime = r.mime || (format === 'gif' ? 'image/gif' : format === 'zip' ? 'application/zip' : 'video/mp4');
        const payload = format === 'gif' ? Buffer.from('GIF89a-mock-result') : VIDEO_BYTES;
        return binary(200, mime, payload, {
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(outName)}`,
          'X-Video-Format': format,
          'X-Video-Input-Bytes': String(r.inputBytes || job.inputBytes || 0),
          'X-Video-Output-Bytes': String(payload.length),
          'X-Video-Duration': String(r.duration || 5),
          'X-Video-Elapsed-Ms': String(r.elapsedMs || 42),
        });
      }
      if (req.method === 'GET' && (m = /^\/video\/v1\/jobs\/([^/]+)$/.exec(url.pathname))) {
        const id = decodeURIComponent(m[1]);
        const job = state.jobs.get(id);
        if (!job) return json(404, { ok: false, error: 'JOB_NOT_FOUND', message: '任务不存在或已过期' });
        return json(200, { ok: true, job });
      }
      if (req.method === 'POST' && (m = /^\/video\/v1\/jobs\/([^/]+)\/cancel$/.exec(url.pathname))) {
        const id = decodeURIComponent(m[1]);
        const job = state.jobs.get(id);
        if (!job) return json(404, { ok: false, error: 'JOB_NOT_FOUND', message: '任务不存在或已过期' });
        if (['succeeded', 'failed', 'canceled', 'expired'].includes(job.status)) {
          return json(409, { ok: false, error: 'CANNOT_CANCEL', message: job.status === 'succeeded' ? '任务已完成，无法取消' : '任务已结束，无法取消' });
        }
        job.status = 'canceled';
        job.cancelRequested = true;
        job.error = { code: 'CANCELED', message: '任务已取消' };
        job.finishedAt = new Date().toISOString();
        return json(200, { ok: true, job });
      }

      return json(404, { ok: false, error: 'NOT_FOUND', message: '接口不存在' });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
