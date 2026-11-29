# 音乐跨媒介收尾设计（给下一位开发 Agent）

> 这份文档是当前创作插件的**交接任务书**。先读它，再读 `docs/music-plan.md`。两者冲突时，以本文件的“当前状态”和“收尾范围”为准；`music-plan.md` 里早期并行设计、旧 UI 草案和未修正的宣传性表述只当背景。

## 0. 当前结论：插件还没有开发完

已经完成并验证的是**音乐本体创作闭环**：写歌、配乐、改编、改谱重唱都能从音乐工作台提交、排队、生成、恢复、播放、下载和进入历史。网关 `music2` 也已经在 `/v1/ov/capabilities` 正确暴露。

还没有完成的是**跨媒介闭环**：

1. `video-bgm` 仍只是协议和路由里的预留值，宿主校验会明确拒绝：`给视频配乐将在画布联动中开放`。
2. 音乐历史不能一键放到画布；用户现在只能手动下载音频，再到画布上传文件。
3. 改谱/改编产生的新作品没有版本链，历史里看不出“这是上一首的第几版”。
4. 画布视频不能用生成的音乐合成一条带配乐的新视频。
5. 音乐 UI 的自动测试主要还是源码静态断言，缺少足够的真实交互级回归。
6. Agent 工具/对话附件里的音乐能力尚未实现；本任务**不要求做**，见 §3。

## 1. 已核实事实，不要重新争论

### 1.1 已实现

- 顶部「音乐」一级工作台在 `src/client/ImageGenPanel.tsx` 挂载，面板是 `src/client/MusicPanel.tsx`。
- 玩法顺序：写歌 → 配乐 → 改编 → 改谱。
- 用户不选模型；路由在 `src/music-model-catalog.ts`：
  - 标准写歌/省钱配乐/带谱改编/改谱：`music2`，¥0.12
  - 精控写歌/精控配乐/快速改编：`ace-step`，¥0.8
  - 成曲写歌：`minimax-music3`，¥3
- 不自动跨价格兜底；只有用户明确点备用方案并确认价格才重试。
- ACE-Step body：`thinking:true`、`batch_size:1`、字符串 seed + `use_random_seed:false`。
- YuE2 body：数字 seed；cover 用 `cot:'melody'` 且不传 `abc`；改谱用 `task_type:'t2m'`、`cot:'full'` 并传 `abc`。
- pending 任务重启后只恢复轮询，不重复提交/扣费。
- 音乐字节由宿主写入 `~/.dsh/dsh-imagegen/music/files/`，文件路由支持 Range/seek。
- 画布文件节点已经支持音频 MIME，并会用 `<audio controls>` 播放；见 `src/client/CanvasFilePreview.tsx`。
- 画布已有宿主导入通道、ffmpeg/ffprobe 工具链、视频拼接/时间线能力；不要为了配乐重新造一套进程/ffmpeg 基础设施。

### 1.2 已做过的真实网关验收

真实任务，不要再为验证这些已证实事实重复扣费：

| 用途 | 任务号 | 结果 |
|---|---|---|
| music2 改谱重唱 | `task_MsyuCvtoNlX7hAaaaeYYy0amIdkVd1Yi` | 30s 完成；54.64s MP3；`Q=72/K:G` 谱头随编辑变化 |
| music2 带谱改编 | `task_tbvqwsLKqZi7FYwjkOZ8KIe6Zydd7sap` | 37.8s 完成；90.80s MP3；返回 242 字符 ABC |
| ace-step 快速改编 | `task_MLCldxTllYzJpHNJVPAFP3iwbKYGF0LH` | 20.5s 完成；15.00s MP3；`audio_duration=15` 精确生效 |

重要事实修正：**music2 带谱改编不保证接近源长度**。15s 器乐参考音产出了 90.8s 音频。产品文案只能说“长度由谱面/曲式规划决定，返回可编辑谱”，不能承诺贴近源长。

### 1.3 网关能力目录已修好

当前配置生效后，`/v1/ov/capabilities` 已有：

```text
generate_music:music2
taskTypes: cover, t2m
transport: videos_task
default: true
params: lyrics
```

这只是客户端能力目录事实，不改变本插件“用户不选模型”的设计。

## 2. 本次交给下一位 Agent 的范围

实现 N1–N3 并补齐测试。**不要顺手做 N4**。

### N1：音乐一键放到画布（低风险，先做）

用户路径：

1. 在音乐历史卡片或详情里点「放到画布」。
2. 宿主把该历史的第一个音频文件复制进画布文件资产库。
3. 工作台切到「画布」。
4. 当前画布出现一个文件节点，节点内可直接播放音频。
5. 不复制粘贴 base64 到画布文档；节点仍引用内容寻址资产。

为什么复制进画布资产库，而不是直接引用 `/music/file/...`：

- 画布资产是内容寻址并可被画布 bundle 导出/导入追踪；
- 音乐历史有保留上限，画布不应因为音乐历史淘汰而丢资产；
- `CanvasAssetRef.assetId`、文件预览和 bundle 都按画布资产语义设计。

### N2：作品版本链（中风险，第二做）

用户路径：

1. 从历史作品点「改谱」或「改编它」。
2. 新完成的作品自动记住上一版。
3. 历史卡片/详情能看出第几版，并能沿上一版/同系列往回看。
4. 用户手工粘贴 ABC 或上传外部音频时不强行编造来源。

### N3：给视频配乐并合成（高风险，最后做）

用户路径：

1. 在画布视频节点上点「配乐」。
2. 切到音乐工作台，进入 `video-bgm` 玩法，看到来源视频标题/时长。
3. 用户只写“想要什么氛围/情绪/乐器”；不要求理解模型。
4. 生成支付的是一条 ACE-Step 精控配乐，默认价格 ¥0.8。
5. 音乐完成后，用户显式点「合成到视频 · 免费」。
6. 宿主用 ffmpeg 把视频与音乐合成为一条**新视频**，写进视频历史；如果来源在画布，则把新视频作为新视频节点放回画布。
7. 原视频不被覆盖。

首版只给两个清晰选项：

- **保留原声混入配乐**：原声 100%，配乐 40%。
- **替换原声**：只要配乐，配乐 100%。

不要做音量自动化、逐段对齐、节拍检测或完整时间线编辑器。

## 3. 明确不做什么

1. 不开放 ACE-Step repaint；上游实测未证明它能保留未改区间。
2. 不承诺“music2 cover 贴近源长”。
3. 不做自动跨价格兜底。
4. 不在主 UI 暴露 `music2 / ace-step / minimax-music3` 名称；它们只能出现在详情/诊断。
5. 不伪造上游进度阶段；仍只显示排队/生成中/等待时间。
6. 不做超过 300 秒视频的整曲配乐。超过上限时提示先剪片段。
7. 不把多 MB 音频写进 JSON 状态或画布文档。
8. 不覆盖原视频、原音乐历史或已有画布资产。
9. 不新增一套 ffmpeg 查找/进程执行逻辑；复用 `src/video-tools.ts` 的 `findTool/runProcess/describeTools/tail` 模式。

## 4. 技术设计

### 4.1 N1：音乐到画布

#### 协议/API

在 `src/protocol.ts` 的 `MUSIC_API` 增加：

```ts
canvasImport: '/api/dsh-imagegen/music/canvas-import'
```

请求：

```ts
{ entryId: string }
```

响应：

```ts
{ ok: true, asset: CanvasAssetRef }
```

#### 宿主路由

在 `src/routes.ts` 增加精确路由 `POST MUSIC_API.canvasImport`：

1. `music.list()` 找 `entryId`。
2. 取 `entry.audios[0]`；没有则返回 `music-not-found` 或 `music-audio-missing`。
3. 从 `audio.url` 取末尾文件名，调用 `music.readFile(file)`。
4. 读取本地文件字节，调用 `canvas.putFile`：
   - `name`: `${entry.title || entry.id}${extension}`
   - `mime`: 音乐文件真实 MIME
   - `origin`: `'generated'`
   - `originId`: `entry.id`
5. 返回 asset。

`canvas.putFile` 在路由依赖里是可选；宿主不支持时返回 `canvas-files-unsupported`。不要绕过 `putFile` 的安全校验。

#### 客户端

扩展现有 `CanvasImportRequest`（`src/client/ImageGenPanel.tsx` 与 `src/client/CanvasWorkspace.tsx` 两处类型要同步）：

```ts
| { source: 'music'; entryId: string }
```

流程：

- `ImageGenPanel` 给 `MusicPanel` 传 `onAddToCanvas`。
- `MusicPanel` 历史操作区在有音频时增加「放到画布」。
- 点击后 parent 设置 `canvasImportRequest` 并切到 `workspace='canvas'`。
- `CanvasWorkspace` 的 import effect 增加 music 分支：
  - 调 `api.musicCanvasImport(entryId)`；
  - 用返回 asset 创建/放置 file node；
  - 调 `onImportRequestHandled`；
  - 失败要显示错误，也要清理 request，避免每次渲染反复请求。

注意：`createFileNode` 现在定义在 `CanvasWorkspace.tsx` 内部，复用它或抽出一个小的纯 helper，不要复制一份尺寸/title 逻辑。

### 4.2 N2：版本链

#### 协议字段

`MusicGenerateRequest` 增加：

```ts
/** The history entry whose audio/score this request derives from. */
sourceEntryId?: string
```

`MusicHistoryEntry` 增加：

```ts
parentId?: string
rootId?: string
/** 1 = original, 2+ = derived take. */
generation?: number
```

pending task 的精简 request 也要带 `sourceEntryId`，否则重启恢复后落库会丢链。

#### 宿主规则

`appendMusicHistory` 在写新 entry 前读现有 entries：

- `request.sourceEntryId` 命中旧 entry：
  - `parentId = sourceEntryId`
  - `rootId = parent.rootId ?? parent.id`
  - `generation = (parent.generation ?? 1) + 1`
- 没命中或没传：不写 parent/root，`generation` 可以省略或写 1，选一种并固定。
- 不许因为 parent 已被 30 条保留策略淘汰而报错；这时只当无来源。

#### 客户端规则

- `loadScoreForEditing(entry)` 提交时带 `sourceEntryId: entry.id`。
- `useEntryAsReference(entry)` 提交时带 `sourceEntryId: entry.id`。
- 修改参数重试如果一个 request 已带 `sourceEntryId`，保留它。
- 历史卡片：有 `generation > 1` 时显示 `v2`/`v3` 这类小徽标。
- 详情里至少提供：
  - 当前版本号；
  - “上一版”按钮（有 parent 且仍在历史中）；
  - “同系列”计数或列表入口。

不要第一版做复杂树图；大多数链是线性，先保证数据不错。

### 4.3 N3：视频配乐生成与合成

#### 请求协议

`MusicGenerateRequest` 增加：

```ts
targetVideo?: {
  url: string
  mime?: string
  durationSeconds?: number
  title?: string
  nodeId?: string
  canvasId?: string
}
```

这条视频**不发给音乐引擎**。它只用于：

- 表单展示来源；
- 决定配乐目标时长；
- 本地合成时定位视频文件。

#### 路由规则

`routeMusic` 已有 `video-bgm → ace-step`，保留。`validateMusicIntent` 改为真正校验：

- `targetVideo` 必填，且 `url` 是宿主后续能解析成本地视频文件的 URL。
- `durationSeconds` 以视频时长为准，采用 `durationMode:'exact'`。
- 视频时长 > 300s：明确报错，要求先剪片段。
- 视频时长 < 5s：仍按 5s 生成，合成时裁到视频长度；UI 要写明这一点。
- 不携带 lyrics、abc、referenceAudio。
- BPM/keyScale 可允许作为高级精控，但首版 UI 不必露出；若用户填了就按 ACE-Step body 正常传。

#### 画布入口

在视频节点 hover toolbar 或上下文菜单加「配乐」。点击后 parent 记录：

```ts
musicVideoTarget = { url, mime, duration, title, nodeId, canvasId }
```

然后切到音乐 workspace。`MusicPanel` 用该 target 初始化 `play='video-bgm'`。

处理完一次要清理 target；否则下次进入音乐面板会莫名其妙仍在视频配乐模式。参考 `openCanvasId/onOpenCanvasHandled` 的一次性语义。

#### 合成 API

在 `MUSIC_API` 增加：

```ts
mixVideo: '/api/dsh-imagegen/music/mix-video'
```

请求：

```ts
{
  musicEntryId: string
  videoUrl: string
  mode: 'mix' | 'replace'
  canvasId?: string
}
```

响应：

```ts
{
  ok: true
  entryId: string
  video: { url: string; mime: string; duration?: number }
}
```

#### 宿主实现

新增 `src/clip-bgm.ts`，不要塞进 `music-engine.ts`：

- 复用 `findTool('ffmpeg') / findTool('ffprobe') / runProcess`。
- 视频 URL 解析复用 `createClipComposer().resolve` 同款思路；最好把“video store URL → local file”的纯函数抽出来共用，而不是复制三份。
- 音乐通过 `musicEntryId → readMusicFile` 得到本地路径。
- ffprobe 必须测量：
  - 视频时长；
  - 视频是否有音频流；
  - 输出时长。
- ffmpeg 只跑一次或两次，稳定优先：
  - 音乐短于视频：`-stream_loop -1` 后 `atrim` 到视频时长；
  - 音乐长于视频：`atrim` 到视频时长；
  - `replace` 或视频无音频：只映射处理后的音乐；
  - `mix` 且视频有音频：`volume` 后 `amix`，最后加限制器避免明显 clipping；
  - 输出永远是新 mp4，不写回输入。
- 用现有视频历史持久化路径发布产物（可复用 `ClipComposer.publish` 或抽共享 helper）。`mode` 先用现有 `'compose'`，不要为了它立刻拓宽 `VideoMode`，除非测试表明别处依赖显示名。

失败必须保留具体 ffmpeg/ffprobe stderr 尾部，但不要泄露本机绝对路径以外的敏感信息。

#### 客户端合成状态

音乐完成且 request 带 `targetVideo` 时，结果卡显示：

- 「试听配乐」
- 「保留原声合成 · 免费」
- 「替换原声合成 · 免费」

点击后进入本地 `mixing` 状态；这不是上游任务，不要把它画成模型生成进度。成功：

- 刷新视频历史；
- 如果有 `canvasId/nodeId`，用现有 `canvasImportRequest` video 分支把新视频加回画布；
- 不清除原音乐历史。

失败：

- 明确显示“配乐已生成，合成失败”，保留重试按钮；
- 不要让用户以为需要重新付费生成音乐。

## 5. 开发顺序和文件边界

按这个顺序做，每一片独立可测试、可提交：

### Slice A：音乐进画布

主要文件：

- `src/protocol.ts`
- `src/routes.ts`
- `src/client/api.ts`
- `src/client/ImageGenPanel.tsx`
- `src/client/CanvasWorkspace.tsx`
- `src/client/MusicPanel.tsx`
- `src/client/locales.ts`
- `scripts/smoke-music.mjs`
- `scripts/smoke-canvas-video.mjs` 或新增 `scripts/smoke-music-canvas.mjs`

先写失败测试：music import 调 `putFile`、客户端请求形状、缺 entry/缺音频/不支持文件资产的错误。

### Slice B：版本链

主要文件：

- `src/protocol.ts`
- `src/music-store.ts`
- `src/music-task-queue.ts`
- `src/client/MusicPanel.tsx`
- `src/client/locales.ts`
- `scripts/smoke-music.mjs`

先写失败测试：parent/root/generation 计算、pending 恢复不丢 `sourceEntryId`、手工输入无来源、parent 被淘汰不报错。

### Slice C：video-bgm 生成表单

主要文件：

- `src/music-model-catalog.ts`
- `src/protocol.ts`
- `src/client/ImageGenPanel.tsx`
- `src/client/MusicPanel.tsx`
- `src/client/CanvasWorkspace.tsx`
- `src/client/locales.ts`
- `scripts/smoke-music.mjs`

先写失败测试：`video-bgm` 不再被通用预留文案拒绝；缺 target 仍拒绝；>300s 拒绝；<5s 按 5s 生成但 target 保留真实视频时长；body 走 ACE-Step exact duration。

### Slice D：ffmpeg 合成

主要文件：

- `src/clip-bgm.ts`（新增）
- `src/routes.ts`
- `src/client/api.ts`
- `src/client/MusicPanel.tsx`
- `src/client/ImageGenPanel.tsx`
- `src/client/locales.ts`
- `scripts/smoke-bgm.mjs`（新增）
- 必要时 `scripts/smoke-canvas-video.mjs`

先写纯函数/假 ffmpeg 测试，再写路由测试。不要让离线测试依赖机器上真的装了 ffmpeg。

### Slice E：最终硬化

- 把新增脚本加入 `package.json` 的 `test`。
- `scripts/verify-script-entries.mjs` 若要求登记，同步更新。
- `scripts/verify-reproducible.mjs` 若新增 component 才需要改；本任务不应新增 component。
- 更新 `docs/music-plan.md`、`CHANGELOG.md`、必要时 `docs/releases/`。
- 跑完整 `pnpm test`，不是只跑 smoke-music。

## 6. 测试方案

### 6.1 离线单元/宿主测试

必须通过：

```bash
pnpm typecheck
pnpm build
node scripts/smoke-music.mjs
node scripts/smoke-bgm.mjs
node scripts/smoke-canvas-video.mjs
node scripts/smoke-panel-interactions.mjs
node scripts/verify-native-ui.mjs
node scripts/verify-pack.mjs
pnpm test
```

其中 `smoke-bgm.mjs` 至少覆盖：

1. 视频无原声 + `mix`：不会引用不存在的 `[0:a]`。
2. 视频有原声 + `mix`：有 `amix`，原声/配乐 volume 正确。
3. `replace`：不映射原声。
4. 音乐短于视频：循环并 trim 到视频时长。
5. 音乐长于视频：trim 到视频时长。
6. 输出为空/ ffmpeg 非零退出：错误可辨。
7. 不写回输入文件。
8. 产物进视频历史并返回 served URL。

### 6.2 交互测试

`smoke-panel-interactions.mjs` 或等价 harness 至少增加：

1. 音乐历史点「放到画布」后，parent 切到 canvas 且 import request 只处理一次。
2. 改谱提交会带 `sourceEntryId`。
3. 历史音频点「改编它」后提交会带同一个 `sourceEntryId`。
4. 视频节点点「配乐」后，音乐面板进入 `video-bgm`，不显示歌词编辑器/成曲档。
5. 完成后出现两个合成按钮；点击后按钮禁用，失败可重试。
6. 主 UI 仍没有模型下拉，用户文案仍不出现模型名。

### 6.3 真实网关验收（需要用户另行批准付款）

N1/N2 不需要真实付款。N3 只需要一条低成本验收：

- 用画布已有 5–15 秒视频；
- 生成一次 `video-bgm`，预计 ¥0.8；
- 验证音乐时长接近目标；
- 本地合成免费；
- 检查输出视频时长与源视频一致、音频存在、画面可播放。

未获用户明确批准前不要跑真实付款。

### 6.4 视觉验收

在能拿到 DSH theme tokens 的机器上跑：

```bash
DSH_ASAR_DIR=/tmp/dshnative/dsh/node_modules node scripts/verify-native-ui.mjs
```

如果能跑截图预览，再检查：

- 音乐工作台空态/任务中/完成态；
- video-bgm 来源芯片；
- 明暗主题；
- 窄宽度不重叠；
- `prefers-reduced-motion` 下循环动画停止。

## 7. 验收条件

只有全部满足，才能说“创作插件的音乐跨媒介部分开发完”。

### N1 音乐进画布

- [ ] 音乐历史有「放到画布」。
- [ ] 点击后画布出现可播放的音频文件节点。
- [ ] 节点字节来自画布资产库，不是把 data URL 写进文档。
- [ ] 删除音乐历史后，画布节点仍可播放。
- [ ] 画布 bundle 导出能追踪该资产（至少不把它当 foreign URL 静默丢掉）。

### N2 版本链

- [ ] 从 A 改谱生成 B，B 的 parent 是 A。
- [ ] 再从 B 改谱生成 C，C 的 root 与 B 相同，generation 为 3。
- [ ] 从历史音频改编也同样入链。
- [ ] 手工粘贴 ABC/上传外部文件不产生假 parent。
- [ ] 重启恢复后版本链不丢。
- [ ] parent 因历史淘汰不存在时，新作品正常落库。

### N3 给视频配乐

- [ ] 画布视频节点能进入 `video-bgm` 流程。
- [ ] 用户看到来源视频、目标时长和预计 ¥0.8。
- [ ] 生成 body 是 ACE-Step exact duration，不带歌词/ABC/reference audio。
- [ ] 完成后可以试听，且必须显式点击才合成。
- [ ] `mix` 输出保留原声并混入配乐；`replace` 输出替换原声。
- [ ] 输出时长与源视频一致（允许 ffmpeg 容器层小误差，验收阈值 ≤0.2s）。
- [ ] 输出是一条新视频历史/新画布节点，不覆盖源视频。
- [ ] 合成失败不会让音乐看起来丢失，也不会要求重新付费。

### 工程硬门槛

- [ ] `pnpm typecheck` 通过。
- [ ] `pnpm build` 通过。
- [ ] `pnpm test` 全量通过。
- [ ] 不泄露任何 API key。
- [ ] 不引入自动跨价格兜底。
- [ ] 主 UI 无模型名。
- [ ] 新增用户文案进入 `locales.ts` 的全部既有语言表；至少 zh/en 语义正确，其他语言不空。

## 8. 交接时的风险提醒

1. **CanvasWorkspace 很大。** 只加 import 分支和入口按钮，不要顺手重构。
2. **视频字节不住在画布资产库。** 视频节点引用 video store URL；音频文件节点引用 canvas asset。两者规则不同，不要混。
3. **`assetUpload` 是图片通道。** 任意文件必须走 `canvasFileUpload/putFile`，不要拿 `canvasUpload` 传音频。
4. **music 历史有 30 条上限。** 这就是为什么画布要复制资产，而不是依赖音乐 URL。
5. **测试不能依赖真 ffmpeg。** 本机有 ffmpeg 是事实，但离线套件要用 seam/fake；真实 ffmpeg 可作为额外本机验证。
6. **先写失败测试再实现。** 这个仓库已有大量 smoke harness，照现有风格写，不要新建另一套测试框架。

## 9. 完成定义汇报格式

下一位 Agent 完成后，汇报必须包含：

1. 每个 slice 的 commit hash。
2. 每条验收命令的退出码。
3. 是否跑过真实 ¥0.8 video-bgm；没跑要明说“未做真实付款验收”。
4. ffmpeg 合成输出的 ffprobe 结果：时长、视频流、音频流。
5. 工作区 `git status` 是否干净。
6. 仍未覆盖的风险，不要只写“全部完成”。
