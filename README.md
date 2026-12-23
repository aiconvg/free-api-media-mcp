# free-api-media-mcp

把 [free-api.aiconvg.xin](https://www.free-api.aiconvg.xin) 工具广场里的音频与视频能力封装为独立 MCP 服务：**音频格式转换/裁剪、多段音频合并、视频转音频（提取音轨）**，以及 **13 类异步视频任务**（压缩、裁剪、格式转换、转 GIF、合并、改尺寸、文字/图片水印、取帧、变速、旋转翻转、局部遮挡、调色、字幕烧录）。

- **独立包**：不修改 02 网站、现有 `mcp_server/`（13 个 TTS/ASR/OCR 工具）或计费/门卫链路；已发布 npm 包 `free-api-media-mcp`，同时提供托管 Streamable HTTP 端点 `https://www.free-api.aiconvg.xin/mcp/media`。
- **两种传输**：`stdio`（默认）与 Streamable HTTP（`POST /mcp`，默认仅回环 `127.0.0.1:8425`）。
- **复用账号额度**：使用 02 网站登录 Bearer JWT 识别用户，共享网页日额度与共享额度包；**默认不降级为游客**。
- **统一文件输入**：音频/视频/水印图/字幕均支持公网/OSS 签名 URL 或 Base64/Data URL；URL 拉取内置 SSRF 防护。
- **统一产物**：音频结果与视频任务结果统一进 TTL 产物存储；HTTP 返回 HMAC 签名下载链接，stdio 返回本地 `file_path`（小文件内联 Base64）。
- **一次调用一个 JSON**：`content[0].text` 为纯 JSON，同时返回匹配的 `structuredContent`；失败返回 `isError: true` 与 `[错误码] 消息`。

## 工具（9 个）

上游由 02 的 TinyFormats 1.6.0 提供，经 02 音频门卫 `/api/audio-gate/quota` 计次（音频与视频任务共用 `audio` 能力）。

| 工具 | 作用 | 上游端点 |
|---|---|---|
| `convert_audio` | 音频格式互转（mp3/wav/m4a/flac/ogg/aac）与裁剪（start/end 秒），可选码率 64–320kbps；≤50MB、≤15 分钟 | `POST /audio/v1/convert` |
| `merge_audio` | 按顺序合并 2–6 个音频，总 ≤50MB、总时长 ≤15 分钟 | `POST /audio/v1/merge` |
| `extract_audio` | 从视频提取音轨为音频（≤100MB、≤5 分钟），可裁剪 | `POST /audio/v1/extract` |
| `submit_video_job` | 提交单文件视频任务（≤200MB、≤10 分钟）：`compress` / `trim` / `convert` / `gif` / `resize` / `watermark`（文字）/ `frames` / `speed` / `rotate` / `mosaic` / `filter` | `POST /video/v1/jobs` |
| `submit_video_parts_job` | 提交多文件分段任务并自动完成「创建 → 逐段 PUT → commit」：`merge`（2–10 段）/ `watermark`（视频+图片）/ `subtitle`（视频+字幕）；总上传 ≤400MB | `POST /video/v1/jobs?parts=` + `PUT .../parts/:i` + `POST .../commit` |
| `get_job` | 查询任务状态/进度/队列位置/结果元数据/错误；只读不计数 | `GET /video/v1/jobs/:id` |
| `download_job_result` | 下载已成功任务的产物并存入 TTL 产物存储；不计数 | `GET /video/v1/jobs/:id/result` |
| `cancel_job` | 取消上传中/排队中/运行中的任务并释放单身份名额；不计数 | `POST /video/v1/jobs/:id/cancel` |
| `get_quota` | 只读查询 `audio` 能力日额度、账号档位与共享额度包余额 | `GET /api/audio-gate/quota` |

### 视频任务参数

| type | 主要参数（JSON 字段 → 上游 query） |
|---|---|
| `compress` | `target_mb`（0.5–200，默认 10）→ `targetMb`；`resolution`（original/1080p/720p/480p） |
| `trim` | `start` / `end`（秒，至少提供一个，`end > start`） |
| `convert` | `format`（mp4/webm/mov/mkv）、`quality`（high/standard/small）、`resolution` |
| `gif` | `start` / `end`（区间 ≤15 秒）、`width`（240/320/480）、`fps`（5/10/15） |
| `resize` | `aspect`（original/16:9/9:16/1:1/4:3/3:4）、`resize_mode`（crop/pad → `mode`）、`quality`、`resolution` |
| `watermark`（文字） | `text`（≤60 字符）、`position`（九宫格 tl/tc/tr/ml/c/mr/bl/bc/br）、`size`（small/medium/large）、`opacity`（0.1–1）、`color`（white/black） |
| `frames` | `frame_mode`（single/grid/multi → `mode`）、`image_format`（jpg/png）；single 用 `time`；grid 用 `count`（4/6/9）与 `width`（320/480/640）；multi 用 `times`（1–9 个秒数，自动排序去重）与 `width` |
| `speed` | `speed`（0.25–4） |
| `rotate` | `op`（cw90/ccw90/180/hflip/vflip） |
| `mosaic` | `style`（mosaic/blur）、`position`、`size` |
| `filter` | `preset`（warm/cool/vivid/mono/film/bright）、`strength`（0.1–1） |
| `merge`（分段） | `files` 2–10 个视频；`resolution`、`quality` |
| `watermark`（图片，分段） | `files=[视频, PNG/JPG/WebP 水印图 ≤5MB]`；`position`、`size`、`opacity` |
| `subtitle`（分段） | `files=[视频, SRT/VTT/ASS/SSA 字幕 ≤2MB]`；`position`（bottom/top）、`size` |

> `submit_video_parts_job` 会在服务端本地先校验全部文件（水印图头/字幕时间轴），再创建任务并逐段 PUT + commit；任何上传/commit 失败都会尽力调用 cancel 释放单身份任务名额。创建被上游拒单时门卫自动返还额度；创建成功后处理失败或取消不返还。

## 快速开始

### 方式 A：stdio（推荐）

```bash
cd media_mcp
npm install
npm run verify

FREE_API_TOKEN='<02 网站登录 Bearer JWT>' node src/index.js
```

MCP 客户端配置示例：

```json
{
  "mcpServers": {
    "free-api-media": {
      "command": "npx",
      "args": ["-y", "free-api-media-mcp"],
      "env": {
        "MCP_TRANSPORT": "stdio",
        "FREE_API_TOKEN": "<02 网站登录 Bearer JWT>",
        "LOG_LEVEL": "error"
      }
    }
  }
}
```

> 已在 npm 发布为 `free-api-media-mcp@0.1.0`，可直接用 `npx -y free-api-media-mcp@0.1.0` 启动；本地开发也可用 `node src/index.js`。

### 方式 B：Streamable HTTP

```bash
cd media_mcp
MCP_TRANSPORT=http MCP_HTTP_HOST=127.0.0.1 MCP_HTTP_PORT=8425 \
  FREE_API_BASE_URL=https://www.free-api.aiconvg.xin node src/index.js

curl -s http://127.0.0.1:8425/healthz
```

HTTP 端点：托管地址 `https://www.free-api.aiconvg.xin/mcp/media`；本地为 `POST /mcp`（Streamable HTTP，JSON 响应）、`GET /healthz`、`GET /version`、`GET /artifacts/:id/:filename`。`GET /mcp` 返回 405 + `Allow: POST`；`/sse` 返回 404。自托管对外暴露必须放在 HTTPS 反向代理后；本包源码不改生产 nginx。

> HTTP 模式通过 JSON 请求体传文件，默认上限 `MCP_JSON_LIMIT=32mb`；**大视频请优先用公网/OSS 签名 URL**，不要用 Base64 塞进 HTTP JSON。stdio 模式可传更大 Base64，但同样受单文件上限（单视频 ≤200MB）与内存约束。

## 环境变量

见 `.env.example`。关键项：

| 变量 | 默认 | 说明 |
|---|---|---|
| `MCP_TRANSPORT` | `stdio` | `stdio` 或 `http` |
| `FREE_API_TOKEN` | 空 | stdio 模式令牌；空则默认拒绝 |
| `FREE_API_BASE_URL` | `https://www.free-api.aiconvg.xin` | 上游基地址（本地调试可指向 mock） |
| `MCP_ALLOW_GUEST` | 关闭 | 设为 `1` 显式允许本机游客模式 |
| `MCP_HTTP_HOST` / `MCP_HTTP_PORT` | `127.0.0.1` / `8425` | HTTP 监听地址与端口 |
| `MCP_PUBLIC_BASE_URL` | 自动取请求 Host | 反代下应设为外部可达根地址，供产物下载链接拼接 |
| `MCP_ARTIFACT_TTL_SEC` | `3600` | 产物有效期（秒） |
| `MCP_ARTIFACT_DIR` | 系统临时目录 | 产物落盘目录 |
| `MCP_INLINE_MAX_BYTES` | stdio `262144` / http `0` | stdio 内联 Base64 上限 |
| `MCP_JSON_LIMIT` | `32mb` | HTTP JSON 请求体上限（Base64 输入用；大文件建议 URL） |
| `MCP_URL_FETCH_TIMEOUT_MS` | `60000` | 服务端拉取 URL 文件超时（毫秒） |
| `MCP_ALLOWED_ORIGINS` | 空（不校验） | 可选 Origin 白名单，支持 `https://*.example.com` |
| `LOG_LEVEL` | `info` | `debug`/`info`/`warn`/`error`/`silent`；日志只走 stderr |

## 输入与产物

- `file` / `files[]`：`{ "url": "https://..." }` 或 `{ "base64": "data:...;base64,...", "filename": "a.mp4" }`，二选一。`filename` 强烈建议带正确扩展名（`.mp3`/`.mp4`/`.png`/`.srt` 等）。
- URL 安全策略：仅 http/https，拒绝账号密码、localhost/.local/.internal；DNS 全部地址校验后拒绝私网/回环/链路本地/保留/组播/云元数据及 IPv4-mapped IPv6、NAT64、6to4、Teredo；连接固定到已校验 IP；重定向逐跳复验 ≤3 跳；单文件有大小上限。
- 产物：`artifact_id`、`filename`、`mime`、`bytes`、`sha256`、`expires_at`、`ttl_seconds`；HTTP 给 `download_url`，stdio 给 `file_path` 且小文件附带 `base64`。
- 视频任务上游结果默认保留 1 小时（`job.expires_at`）；本地产物 TTL 默认 3600 秒，过期后需重新提交任务。

## 错误码

| 错误码 | 含义 |
|---|---|
| `AUTH_REQUIRED` | 未提供令牌且未显式开启游客模式 |
| `AUTH_INVALID` | 令牌无效/过期，或产物下载签名无效 |
| `QUOTA_EXCEEDED` | 上游 429：日额度/共享额度包已用尽，或 `VIDEO_USER_BUSY`（当前身份已有进行中的视频任务） |
| `PAYLOAD_TOO_LARGE` | 输入文件/请求体超过上限或上游 413 |
| `INVALID_PARAM` | 入参校验失败、不支持的格式/扩展名、本地校验失败、任务未完成/已过期/不存在/不可取消、产物不存在或已过期 |
| `URL_NOT_ALLOWED` | URL 协议/主机名/解析地址被 SSRF 策略拒绝 |
| `FILE_FETCH_FAILED` | 公网文件下载失败、重定向过多或 DNS 解析失败 |
| `SERVICE_UNAVAILABLE` | 上游超时（含 504）/网络不可达/503（含 `VIDEO_QUEUE_FULL` 队列已满） |
| `UPSTREAM_ERROR` | 上游 5xx、响应格式异常或非预期错误 |
| `CONFIG_ERROR` | `FREE_API_BASE_URL` 配置不合法 |

> 视频任务状态错误（`JOB_NOT_READY` 409、`JOB_EXPIRED` 410、`JOB_NOT_FOUND` 404、`CANNOT_CANCEL` 409 等）统一映射为 `INVALID_PARAM`，原始错误码保留在 `ToolError.details` 中并在消息里保留上游原因。

## 边界与未包含能力

- **不包含**：图片处理（走 `free-api-image-mcp`）、PDF 工具箱（走 `free-api-pdf-mcp`）、文档/表格/字幕格式转换与简繁处理（走 `free-api-docs-mcp`）、09 公众号发布、12 安卓手机、01 运维能力。
- **不做视频链接转文字**：`/video` 的链接转写（TTS/ASR 链路）不在本包；本包只封装 TinyFormats 音频与视频任务。
- **不代持页面 Cookie**：只接受登录 Bearer JWT；不读取、不转发 `/api/*-gate/session` Cookie。
- **不提供本地暂存式断点续传**：`submit_video_parts_job` 在单次工具调用内完成创建/逐段 PUT/commit；超大视频（接近 200MB×多段）会占用较多内存，建议优先用 URL 输入并控制段数/总大小。
- **不改生产**：源码不修改 02 门卫/nginx/计费、不修改现有 `mcp_server/`；托管实例由项目方维护。
- 音频/视频额度口径参考：游客 3 / 免费 20 / 付费 100（与文档类 10/50/200 不同，以 02 实际配置为准）；与全站共享额度包（1 包 = 1000 积分 = +50 次）。

## 配套 Skill

`skill/free-api-media/SKILL.md`：面向 Agent 的工具选择、异步任务流程、鉴权前提与调用示例。

## 验证

```bash
npm run verify
```

离线执行 4 步：语法检查 → 媒体单测（49 项，mock 上游：音频 3 端点、视频 11 类单文件参数映射、merge/图片水印/字幕分段流程、状态机/取消/失败自动 cancel、SSRF、鉴权 fail-closed、错误映射、TTL 签名下载）→ stdio MCP 冒烟（14 项）→ Streamable HTTP 冒烟（15 项）。结果写入 `verify-results/latest.json`（已 gitignore）。

另对真实上游 TinyFormats 1.6.0 测试隧道（`127.0.0.1:18796`，无门卫）直接核对了契约：`/audio/v1/convert`、`/audio/v1/merge` 返回 `X-Audio-*` 头；`/video/v1/jobs` 单文件压缩与 `parts=2` 合并的创建 → PUT → commit → 轮询 → `/result` 全流程及 `X-Video-*`/`Content-Disposition` 头。

## License

MIT
