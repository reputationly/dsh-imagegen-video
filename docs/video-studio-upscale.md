# 视频工作台：文生 / 首尾帧 / 参考生视频与超分

本次把视频链路里已经存在的三种玩法与 MaaS 的实际能力对齐，并补上两种「超分」：

1. **生成时超分**：MiniMax H3 的 2K 档走网关侧「768P 原生渲染 → RelayVSR 超分」。
2. **独立视频超分**：对已经生成的视频或用户上传的成片调用 `relayvsr`，输出宽高 ×2 的新视频。

## 三种生成玩法

视频工作台的模式按钮与 `video-model-catalog.ts` 按模型能力收窄：

| 玩法 | `VideoMode` | 线上请求 | UI |
|---|---|---|---|
| 文生视频 | `text` | `metadata.image_mode=text-to-video`，无素材字段 | 提示词 + 模型 / 比例 / 分辨率 / 时长 |
| 首尾帧 | `keyframe` | 一张图走首帧 i2v；两张图走 `first-last-frame` 的 flf2v，顶层 `image` / `images` | 首帧、尾帧两个素材槽 |
| 参考生视频 | `reference` | `metadata.image_mode=reference`，参考图放 `metadata.src_ref_images`（不占首帧槽） | 参考素材槽 + 提示词 |

这些玩法在本次之前已有实现；本次补的是分辨率选项（H3 从只有 768P 改为 `768P / 2K`），以及完整回归验证。MaaS 的 `minimax-h3-2k` / `minimax-h3-ref-2k` 聚合模型继续按模型名自动选择。

## 2K 生成时超分

MaaS 的能力表里 `minimax-h3-2k` 的 `resolution` 枚举是 `768P`、`2K`。代码现在把 `2K` 加进 `VideoResolution`，视频工作台会显示两个真实档位；`h3v2SubmitBody` 把选中的档位写进 `metadata.resolution`（回退仍是 768P）。

真实探针（2026-12-19）：

- `POST /v1/videos`：`model=minimax-h3-2k`、`duration=1`、`metadata={resolution:"2K", image_mode:"text-to-video", ratio:"16:9", generate_audio:false}`。
- 约 130 秒后完成，实际时长 1.625 秒，视频为 **2688×1536 HEVC**（2K）。

## 独立视频超分（RelayVSR）

### 协议（实测）

- `relayvsr` 出现在 `/v1/models`（`openai-video` 类型），但不在 `/v1/ov/capabilities` 里；因此它不从通用视频模型下拉中选，而是作为工作台里的「视频超分」模式。
- 提交：`POST /v1/videos`，`{ model: "relayvsr", prompt, metadata: { video: <签名 URL> } }`。
- `prompt` 必填；`metadata.video` 必填（错误文案：`模型 relayvsr 的任务类型 sr(超分)需要源视频:请在 metadata.video 提供视频 URL 或 base64`）。
- 源视频先从浏览器以 data URL 交给宿主；宿主按 H3 相同的 `POST /v1/ov/files` multipart 上传，URL 再放进 `metadata.video`。浏览器没有网关密钥，连不上这个上传接口。
- `GET /v1/videos/{id}` 轮询；完成后成片在 `metadata.url`，使用现有 video 下载/持久化链路。
- 只发送已实测的字段；不发送 `duration`（输出保持源片时长）。`sr_ratio`/`target_size` 的额外探针没有改变默认的 2× 输出，所以没有把未验证的参数做成界面承诺。

### 实测结果

- 把一段 640×360、2 秒 H.264 的小视频上传后提交 `relayvsr`，约 40 秒得到 **1280×720、2 秒 HEVC**，宽高 ×2、时长不变。

首尾帧与参考生视频也通过真实 MaaS 跑过（1 秒请求、768P、`generate_audio` 默认 true，经本插件的 `ImageGenerationRuntime` 提交并落盘）：

| 模式 | 模型 | 耗时 | 成片 |
|---|---|---|---|
| 首尾帧（两张 1024² 图） | `minimax-h3-2k` | 约 115 秒 | 1536×1536 HEVC，1.625 秒 |
| 参考图 | `minimax-h3-ref-2k` | 约 207 秒 | 2688×1536 HEVC，1.625 秒 |

参考图走的是 `metadata.image_mode=reference` + `metadata.src_ref_images`，没有占用首尾帧的顶层 `image/images` 槽。

### 界面

- 视频模式栏新增「视频超分」；进入后隐藏普通提示词与比例/时长选择器，改为：
  - 上传源视频（MP4 / MOV / WebM / MKV，最多 15 MB，避免 24 MiB 的 JSON 请求体被 base64 撑爆）；
  - 或从「视频历史」选一个已生成的视频；
- 每个已完成视频任务下方新增「超分」按钮，可以一键把该成片预填为超分源；
- 提交走既有 `videoTaskSubmit` 队列（`mode:"upscale"`, `model:"relayvsr"`, `sourceVideo`），源视频从任务列表/轮询摘要中剥离；结果作为新的视频历史进入列表，不覆盖源片。

### 边界

- 独立超分目前只支持 2× 默认档（源 640×360 → 1280×720）；不是「任意 4K」的承诺。
- 上传源最大 15 MB；从历史选择且源文件大于 15 MB 时同样会提示压缩/裁剪。
- 分层的 `design-layer-2` 与此无关；视频超分不会修改原视频文件。

## 验证

- `scripts/smoke-maas-families.mjs`：H3 的 768P/2K 列表、`relayvsr` 族。
- `scripts/smoke-maas-wire.mjs`：2K 的 `metadata.resolution`，RelayVSR 的 `/ov/files` 上传 → `metadata.video` →轮询 → 下载，以及缺源视频的提交前拒绝。
- `scripts/smoke-video.mjs` V13：运行时把 upscale 任务写入视频历史，`mode=upscale` / `model=relayvsr` 可读回。
- `scripts/smoke-panel-interactions.mjs` U9：视频工作台的「视频超分」模式、源视频选择、RelayVSR 请求体。
- 全量 `pnpm test` 通过（见交付时的测试日志）。

## 参考

- [MiniMax 图片生成指南](https://platform.minimax.io/docs/guides/image-generation)
- [RelayVSR LightX2V 推理文档](https://github.com/ModelTC/LightX2V/blob/main/scripts/relayvsr/README_zh.md)
- 仓库内 MaaS 探针与约定：`docs/maas-adapter.md`
