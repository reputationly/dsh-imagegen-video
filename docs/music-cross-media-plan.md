# 音乐跨媒介收尾设计（给下一位开发 Agent）

> 这份文档是当前创作插件的**交接任务书**。先读它，再读 `docs/music-plan.md`。两者冲突时，以本文件的“当前状态”和“收尾范围”为准；`music-plan.md` 里早期并行设计、旧 UI 草案和未修正的宣传性表述只当背景。
>
> 本文件的协议、字段和接缝已在 2026-11-29 逐条对代码核对过（正文里带文件:行号的都是核对点）。行号会随改动漂移，**以函数名/符号名为准**；如果你读到某处代码和本文不符，先按符号名找，再回来改这份文档。
>
> **状态：N1–N3 已实现，工程验收与真实 ¥0.8 网关验收均通过（1.35.0-suanli.3）。** 下面第 0–9 节保留为施工说明与验收依据；实现与本文的差异、验收结果和剩余风险见文末 **§10 实施记录**。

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
| ace-step 快速改编 | `task_MLCldxTllYzJpHNJVPAFP3iwbKYGF0LH` | 20.5s 完成；15.00s MP3。输入参考也是 15s，所以这**不能**证明 cover 会读取 `audio_duration`；不要把它当参数契约证据 |

重要事实修正：**music2 带谱改编不保证接近源长度**。15s 器乐参考音产出了 90.8s 音频。产品文案只能说“长度由谱面/曲式规划决定，返回可编辑谱”，不能承诺贴近源长。

同样，ACE-Step cover 的 15s 结果只证明任务成功且没有原样返回；上游代码注释明确指出 cover 可能忽略 `audio_duration`。video-bgm 必须走 `t2m`，不要借用 cover 的参数语义。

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

### 2.0 整体制作逻辑：三条用户链路怎么接上

先按三条链路理解产品，不要只按 API 拼功能：

- **音乐成品复用链**：写歌/配乐/改编/改谱 → 音乐历史 →「放到画布」→ 画布音频文件节点。这个节点用于试听、整理和随画布迁移；首版**不**把“音频节点连到视频节点”解释成合成指令。
- **音乐版本迭代链**：历史作品 → 改谱/改编 → 新版本 → 再改。版本链回答“这一版从哪一版来”，不负责评价哪版更好。
- **视频配乐链**：画布视频节点 → 生成配乐 → 试听 → 本地合成 → 新视频节点。只有这条链会产出带配乐的新视频。

视频配乐链跨画布、付费生成、免费本地合成和资产回写，是最容易断的一条；端到端过程必须是：

1. **用户在画布上已经有一条视频。** 视频节点仍是引用 video store/gallery 的节点，不把视频字节复制进画布文档。
2. **用户从视频本身发起「配乐」。** 主入口是视频节点已有的 hover toolbar；右键菜单是平行入口。不要让用户先去音乐页猜“视频配乐”藏在哪里。
3. **工作台切到音乐，并进入带上下文的 `video-bgm` 表单。** 顶部显示来源视频标题、节点记录的时长（缺失时写“提交时检测”）和“不会上传视频，只用它的时长在本地合成”的说明。用户只需要写氛围/情绪/乐器；真实时长仍以提交前宿主 ffprobe 为准。
4. **提交前先本地预检，不通过就不收费。** 宿主解析视频 URL、用 ffprobe 测时长/音频流/宽高，并确认 ffmpeg 可用。视频不可解析、超过 300 秒、工具缺失，都在 ¥0.8 支付前失败。
5. **用户明确看到价格后提交生成。** 生成中只有排队/生成中/等待时长，不伪造“正在扒谱/正在对齐节拍”等上游不存在的阶段。
6. **音乐生成后先试听，不自动合成。** 用户可能不喜欢这条配乐；重生成才是再次付费。合成本地执行、免费，但必须由用户显式点击。
7. **用户二选一：**「保留原声混入配乐」（原声 100%，配乐 40%）或「替换原声」。合成状态叫“本地合成中”，不要画成模型生成进度。
8. **输出是一条新视频。** 写进视频历史；如果来源画布仍存在，就作为新视频节点放回原画布。原视频、原音乐、原画布节点都不覆盖。
9. **后续迭代沿两条链走。** 音乐可以改谱/改编形成版本链；视频可以再次从新节点或原节点发起配乐。首版不做自动节拍对齐和完整时间线编辑。

收费边界必须在 UI 和测试里一致：

| 动作 | 是否收费 | 用户看到的承诺 |
|---|---:|---|
| 打开 video-bgm 表单；提交时的本地 ffprobe 预检 | 免费 | 先做检查，失败不扣费 |
| 生成配乐 | ¥0.8 / 次 | 精控方案；用户确认后提交，主 UI 不暴露模型名 |
| 重新生成一条配乐 | 再收 ¥0.8 | 明确是新的生成，不伪装成免费修改 |
| 保留原声/替换原声合成 | 免费 | 本地 ffmpeg，可重复试两种模式 |
| 把音乐/视频放到画布 | 免费 | 本地资产/引用操作 |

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

1. 在画布视频节点的 hover toolbar（或右键菜单）点「配乐」。
2. 切到音乐工作台，进入 `video-bgm` 玩法，看到来源视频标题/节点记录时长和“本地预检失败不收费”的说明。
3. 用户只写“想要什么氛围/情绪/乐器”；不要求理解模型。
4. 提交前宿主先解析视频并 ffprobe；视频不可用、超长或 ffmpeg/ffprobe 缺失时不收费。
5. 预检通过后，生成支付的是一条 ACE-Step 精控配乐，默认价格 ¥0.8。
6. 音乐完成后先试听，用户显式点「保留原声合成 · 免费」或「替换原声合成 · 免费」。
7. 宿主用 ffmpeg 把视频与音乐合成为一条**新视频**，写进视频历史；如果来源画布仍存在，则把新视频作为新视频节点放回原画布。
8. 原视频、原音乐、原画布节点不被覆盖。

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
10. 首版不做“任意历史音乐 + 任意历史视频”的自由配对入口；但**已经按 video-bgm 生成的音乐必须保存 `targetVideo`**，之后从音乐历史里仍能继续免费合成。任务行在宿主内存里最多保留 30 条，宿主重启后只剩历史，不能把这条已付费配乐变成“只能重新生成”。自由配对是范围决定；丢失已生成配乐的合成上下文不是范围决定，是必须修的问题。
11. 不为配乐合成拓宽 `VideoMode`：产物先用 `'compose'` 落库。已知代价是视频历史与画布徽标会显示「拼接合成」（`src/client/locales.ts:1703` 的 `video.mode.compose`），对配乐产物是不准确的标签。**待定项**：如果用户后来要求区分，加一个 `'bgm'` 字面量即可（3 个语言表各 1 键 + `VideoMode` 加一项），不要现在顺手做。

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
2. 取 `entry.audios[0]`；没有则返回 `music-not-found` / `music-audio-missing`。
3. 从 `audio.url` 取末尾文件名，调用 `music.readFile(file)`（它返回 `{ path, size, mime }`）。
4. 用 `fs.readFile(path)` 读字节（`routes.ts` 现在只 import 了 `node:fs/promises` 的 `mkdir/stat`，要补 `readFile`），调用 `canvas.putFile`：
   - `name`: `${entry.title || entry.id}${extension}`
   - `mime`: `music.readFile` 给出的真实 MIME（不要用请求里的、也不要猜）
   - `origin`: `'generated'`
   - `originId`: `entry.id`
5. 返回 asset。

`extension` 的来源要写死，别留成形容词：优先取 `audio.url` 里的后缀（`path.extname`），没有就用 `mime → EXTENSION_BY_MIME`，两者都没有才 `.mp3`。`title` 不必在这里 sanitize——`putFile` 会过 `safeFileName`。名字里带上正确后缀是为了用户下载后可识别；资产文件本身的扩展名主要由真实 MIME 决定，不要把“文件名后缀”误当成安全边界。

容量与类型都已确认可用，不要再自己加一层判断：`putFile` 允许 `audio/*`，上限 `MAX_CANVAS_FILE_BYTES = 50MB`（`src/canvas-store.ts:11`），生成的 90s MP3 远在阈值内。

`canvas.putFile` 在路由依赖里是可选（`src/routes.ts:310`）；宿主不支持时返回 `canvas-files-unsupported`，与既有上传路由同一个文案（`src/routes.ts:2299`）。不要绕过 `putFile` 的安全校验。

#### 客户端

扩展现有 `CanvasImportRequest`（`src/client/ImageGenPanel.tsx` 与 `src/client/CanvasWorkspace.tsx` 两处类型要同步）：

```ts
| { source: 'music'; entryId: string }
```

流程：

- `ImageGenPanel` 给 `MusicPanel` 传 `onAddToCanvas`。
- `MusicPanel` 历史操作区在有音频时增加「放到画布」（现有历史卡片的操作区就在 `src/client/MusicPanel.tsx:693` 一带，`useEntryAsReference` / `loadScoreForEditing` 旁边）。
- 点击后 parent 设置 `canvasImportRequest` 并切到 `workspace='canvas'`。
- `CanvasWorkspace` 的 import effect 增加 music 分支：
  - 调 `api.musicCanvasImport(entryId)`；
  - 用返回 asset 创建/放置 file node；
  - 调 `onImportRequestHandled`；
  - 失败要显示错误，也要清理 request，避免每次渲染反复请求。

music 分支的幂等键用 `music:${entryId}`，写进现有的 `processedImport.current`（`src/client/CanvasWorkspace.tsx:5160` 那个 effect 已经在这么做）；request 被清空时该 ref 会复位，所以同一首歌连点两次会得到两个节点，这是想要的行为。

两个既有行为不要“修”：effect 在 `document === null` 时会早退且**不**标记已处理，等文档加载完再跑（切到画布第一次挂载必然经过这个状态）；空库时打开的是**不落盘的草稿**（`src/client/CanvasWorkspace.tsx:5214`），第一次编辑才真正建画布。验收里的“画布出现音频节点”必须在这个场景也成立。

注意：`createFileNode` 现在定义在 `CanvasWorkspace.tsx` 内部（`src/client/CanvasWorkspace.tsx:2813`），复用它或抽出一个小的纯 helper，不要复制一份尺寸/title 逻辑。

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

pending task 的精简 request 也要带 `sourceEntryId`，否则重启恢复后落库会丢链。要改三处一起改，漏一处就只在“重启之后”才失效、平时测试全绿：

1. `PendingMusicTask.request` 的类型（`src/music-store.ts:172`）；
2. 提交成功时手抄的那份镜像（`src/music-task-queue.ts:59`）；
3. 恢复时重建 request 的那份（`src/music-task-queue.ts:161`）。

**还必须同步 `parseMusicRequest`（`src/routes.ts:1060`）**：它是逐字段白名单，不在里面的字段会被静默丢弃，`sourceEntryId` 不加上就等于 N2 完全没生效，而且不报错。

#### 宿主规则

`appendMusicHistory` 在写新 entry 前读现有 entries：

- `request.sourceEntryId` 命中旧 entry：
  - `parentId = sourceEntryId`
  - `rootId = parent.rootId ?? parent.id`
  - `generation = (parent.generation ?? 1) + 1`
- 没命中或没传：不写 parent/root，**`generation` 一律省略**（不要写 1）。选定了就固定：读的地方按 `entry.generation ?? 1` 处理，新数据不写冗余值，旧数据也不需要迁移。
- 不许因为 parent 已被 30 条保留策略淘汰而报错；这时只当无来源。

#### 客户端规则

- `loadScoreForEditing(entry)` 提交时带 `sourceEntryId: entry.id`。
- `useEntryAsReference(entry)` 提交时带 `sourceEntryId: entry.id`。
- 修改参数重试如果一个 request 已带 `sourceEntryId`，保留它（`editTaskParams` 从 `task.request` 还原表单，把这一项也还原到 state 里）。
- `sourceEntryId` 绑定的是**用户的点击动作**，不是内容相似度：点「改谱」载入 A 之后，用户把 ABC 整段换掉再提交，仍然算 A 的派生。不要加“内容和原谱是否相似”的判断——那是一个猜不出正确答案的启发式。
- 允许**兄弟版本**：同一个 parent 连点两次「改谱」会产生两个 `generation` 相同的派生。不要为此在宿主端去重或改编号；链仍然线性可读，只是分叉。第一版不做树图，就是接受这一点。
- 历史卡片：有 `generation > 1` 时显示 `v2`/`v3` 这类小徽标。
- 详情里至少提供：
  - 当前版本号（`entry.generation ?? 1`）；
  - “上一版”按钮（有 parent 且仍在历史中——parent 被 30 条上限淘汰时**不显示**，不要显示一个点了会报错的按钮）；
  - “同系列”计数或列表入口（`rootId` 相同即同系列；没有 `rootId` 的条目自成一系列，计数为 1）。

不要第一版做复杂树图；大多数链是线性，先保证数据不错。

### 4.3 N3：视频配乐生成与合成

#### 请求协议

先在 `src/protocol.ts` 定义并复用同一个 target 类型，不要在客户端/宿主各写一份：

```ts
export interface MusicVideoTarget {
  url: string
  mime?: string
  /** Client hint only at parse time; the host overwrites it with the probed duration before submit. */
  durationSeconds?: number
  title?: string
  nodeId?: string
  canvasId?: string
}
```

`MusicGenerateRequest` 与 `MusicHistoryEntry` 都增加：

```ts
targetVideo?: MusicVideoTarget
```

这条视频**不发给音乐引擎**。它只用于：表单展示来源、宿主预检、决定配乐目标时长、本地合成时定位视频文件。

`targetVideo` 必须穿过四处，少一处就会有“平时正常、重启/换机才坏”的 bug：

1. `parseMusicRequest`（`src/routes.ts:1060`）必须放行 `targetVideo`。**同时注意第 1063 行的 `play` 兜底**：它把任何未知值映射成 `'song'`，所以 `'video-bgm'` 不放行会被当成写歌**真的提交并计费**，而不是报错。解析时必须新建一个只含 `url/mime/durationSeconds/title/nodeId/canvasId` 的白名单对象，不能把客户端 object 原样塞进 request；`title` 裁到 160 字符，非字符串/非有限数字字段直接省略。
2. `PendingMusicTask.request` 的类型、提交成功时手抄的 pending 镜像、恢复时重建 request 的三处都要带 `targetVideo`（都是纯文本，没有字节）。
3. `MusicHistoryEntry` 也要带 `targetVideo`：`appendMusicHistory` 目前是逐字段手抄（`src/music-store.ts:93`），不显式复制就会丢。它很小，必须持久化；这样宿主重启且任务已完成后，用户仍能从历史中的这条配乐继续免费合成。
4. 客户端结果卡从 `MusicTaskSummary.request.targetVideo` 判断“这条是配乐任务”；历史卡从 `MusicHistoryEntry.targetVideo` 判断“这条配乐可以继续合成”。两者是同一份元数据，不做第二套平行状态。

#### 提交前 preflight：先检查，后收费

`validateMusicIntent` 仍保持纯函数，只做结构性校验：`targetVideo` 必填、URL 非空、不能携带 lyrics/abc/referenceAudio、明显的声明时长超限可以先拒绝。它不读文件、不跑进程。

真正的视频检查必须在 `MUSIC_API.submit` 路由里、`runtime.musicQueue.submit` 之前完成。流程：

1. 只允许宿主自己的两种已发布视频 URL：`VIDEO_API.file/<file>` 与 `GALLERY_API.videoFile/<file>`。解析失败返回 `video-unresolvable`。
2. 用 ffprobe 实测：时长、是否有音频流、视频流宽度/高度、codec/format；rotation/display matrix 能读到就读，读不到不阻塞。
3. 找不到 ffmpeg/ffprobe：返回 `bgm-tools-missing`（附 `describeTools`），**不提交计费任务**。
4. probe 失败：返回 `bgm-probe-failed`，不提交计费任务。
5. 实测时长 >300s：返回明确错误，要求先剪片段，不提交计费任务。
6. 视频 codec/container 不能用 `-c:v copy` 装进 mp4 时返回 `bgm-unsupported-video`，不提交计费任务。首版接受 copy-compatible mp4/mov 里的 h264/hevc；其他组合不为它们静默重编画面。插件自身生成的 mp4 是主路径。
7. 实测时长 <5s：按 5s 生成，合成时裁到视频长度；UI 在提交前写明这一点。
8. preflight 成功后，用实测值重写 `targetVideo.durationSeconds`；生成目标时长用 `max(5, Math.ceil(实测时长 * 10) / 10)` 写进 `request.durationSeconds`，并设 `durationMode:'exact'`。ACE-Step 的 `audio_duration` 接受数字，但它只是目标锚点，不承诺毫秒级等长：产出偏长就在本地裁掉，偏短就在本地循环补齐。不要相信客户端声明值。

这一步实现于 `src/clip-bgm.ts` 的 probe 半层（Slice C 先落 probe，Slice D 再落 mix）。`validateMusicIntent` 保持可离线单测；preflight 用注入的假 probe 测路由。

`routeMusic` 已有 `video-bgm → ace-step`，保留。生成 body 是 ACE-Step `t2m` 并携带目标 `audio_duration`，不带歌词/ABC/reference audio。这里的 `durationMode:'exact'` 是内部路由意图，不是对用户承诺“毫秒级等长”；最终对齐由本地 loop/trim 完成。BPM/keyScale 可作为高级精控允许，但首版 UI 不必露出。

#### 画布入口与 parent 接线

入口不是“只能右键菜单”。源码里视频节点已经有 hover toolbar（`src/client/canvas/node-body.tsx` 的视频分支），所以正确交互是：

- **主入口：视频节点 hover toolbar 的「配乐」按钮**，放在抓末帧/收藏附近；
- **平行入口：视频节点右键菜单的「配乐」**，与预览/下载/抓末帧并列。

要改的接缝：

1. `src/client/canvas/node-body.tsx`：视频 hover toolbar 加按钮；`NodeBodyActions` 加 `requestVideoBgm(node)`。
2. `src/client/CanvasWorkspace.tsx`：`nodeBodyActions` memo 实现该动作；`CanvasWorkspaceProps` 新增 `onVideoBgmRequest?: (target: MusicVideoTarget) => void`。
3. `src/client/canvas/context-menu.tsx`：视频节点分支加菜单项；`CanvasContextMenuActions` 加同名动作。
4. `src/client/CanvasWorkspace.tsx`：`contextMenuActions` memo 复用同一个 `requestVideoBgm` 实现，不复制逻辑。
5. `src/client/ImageGenPanel.tsx`：给 `CanvasWorkspace` 传 `onVideoBgmRequest`，把 target 写入 `musicVideoTarget` 并切到 `workspace='music'`。
6. `MusicPanel` props 新增 `videoTarget?: MusicVideoTarget` 与 `onVideoTargetHandled?: () => void`；effect 消费一次后必须调用 handled，否则下次进入音乐会莫名停留在 video-bgm。

target 数据全在节点上，不要为了填它再发一次请求：URL/MIME/时长提示取 `node.metadata.video`，标题取 `node.title`，画布 id 取当前 `document.id`，节点 id 取当前节点。这里的 duration 只是显示 hint，提交前会被宿主 ffprobe 实测值覆盖。

`MusicPanel` 初始化 `play='video-bgm'` 后，要顺手改这些文案函数，否则会显示“写歌”的标题、副标题和按钮：`playTitle` / `playSubtitle` / `promptPlaceholder` / `submitLabel` / `routeReason`（`src/client/MusicPanel.tsx:47–81`）各加一条 video-bgm 分支，并新增对应 locale 键。表单隐藏歌词编辑器、成曲档、cover strength、ABC 编辑器。

视频配乐在左侧玩法导航里也要有一个**发现入口**，但它不是可空手进入的普通玩法：没有 target 时显示为禁用/提示态「从画布视频节点发起」，点击只给说明，不切换表单、不提交；有 target 时它是当前玩法。用户手动切去写歌/配乐/改编/改谱时清空 target；失败任务的“修改参数重试”如果仍是 video-bgm，必须恢复同一个 target，否则重试会因为缺 target 被宿主拒绝。

#### 合成 API

在 `MUSIC_API` 增加：

```ts
mixVideo: '/api/dsh-imagegen/music/mix-video'
```

请求：

```ts
{
  musicEntryId: string
  mode: 'mix' | 'replace'
}
```

宿主从 `musicEntryId → MusicHistoryEntry.targetVideo` 取视频 URL 与画布上下文；客户端不再单独传 `videoUrl/canvasId`。这样有两个好处：用户不能拿同一条音乐手工拼到任意视频上（自由配对仍是显式非目标），也不会因为客户端重新发送一份不一致的 target 而产出来源错误的视频。历史没有 `targetVideo` 时返回 `bgm-target-missing`，只在旧数据/异常数据上出现。

响应：

```ts
{
  ok: true
  entryId: string
  video: { url: string; mime: string; duration?: number }
}
```

`targetVideo.url` 只接受宿主自己的两种已发布视频 URL，解析不出来一律 `video-unresolvable`，永远不要把历史里的字符串当文件路径用。其余失败码要各自可辨，客户端据此决定“能不能重试”：`music-not-found`、`music-audio-missing`、`bgm-target-missing`、`bgm-tools-missing`、`bgm-probe-failed`、`bgm-unsupported-video`、`bgm-encode-failed`（带 stderr 尾部）、`video-publish-failed`。

这个接口**免费**，不产生上游调用；它也不该出现在任何计费/价格文案里。

#### 宿主实现

新增 `src/clip-bgm.ts`，不要塞进 `music-engine.ts`。这个文件必须能离线测，所以把“算什么命令”和“跑命令”分开：

- 纯函数（导出，`scripts/smoke-bgm.mjs` 直接断言）：
  - `bgmDurationPlan({ videoSeconds, videoHasAudio, musicSeconds, mode })` → 决定 `loopMusic`、目标时长、要不要 `amix`；
  - `canCopyVideoToMp4({ codecName, formatName })` → 首版只接受 h264/hevc 且 format 为 mp4/mov 家族；webm/mkv/其他 codec 一律 false；
  - `buildBgmMixArgs(...)` → 返回完整 argv，测试逐项断言顺序。
- 执行层：`createClipBgmMixer()`，内部用 `findTool('ffmpeg') / findTool('ffprobe') / runProcess`，构造方式与 `createClipComposer()` 相同（无参、首次使用时才解析工具路径）。

URL/路径解析：

- 视频 URL → 本地文件：把 `clip-compose.ts` 的 `videoFileFrom`（约 321 行）连同 `CLIP_SOURCES` 抽成可导出的小函数，配乐与拼接共用一份，不要复制第三份。
- 音乐：`musicEntryId → entry.audios[0].url → readMusicFile(file).path`。宿主直接读本地文件，不要经过 HTTP。

ffprobe 必须测量：输入视频时长、是否有音频流、宽度、高度、codec/format、音乐时长、输出时长；rotation/display matrix 能读到就记录。音乐时长不能信历史里的上游返回值，因为它可能缺失或只是容器元数据。提交和合成两次都以实测值为准。两者不一致不报错，按合成时的实测长度出片。宽高读不到时按 `bgm-probe-failed` 失败，因为产物元数据必须说真话。

ffmpeg argv 顺序定死：

```text
ffmpeg -hide_banner -y
  -i <video>
  [-stream_loop -1] -i <music>        # 仅 musicSeconds < videoSeconds 时循环
  -filter_complex <filter>
  -map 0:v:0 -map [aout]
  -t <videoSeconds>
  -c:v copy -c:a aac -b:a 192k
  -movflags +faststart
  <output.mp4>
```

filter 定死两种形状。`D` 是视频实测秒数（三位小数）：

```text
# replace，或 mix 但源视频无音频：
[1:a]atrim=0:D,asetpts=PTS-STARTPTS,aformat=sample_rates=48000:channel_layouts=stereo,volume=1.0[aout]

# mix 且源视频有音频：
[0:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=1.0[orig];
[1:a]atrim=0:D,asetpts=PTS-STARTPTS,aformat=sample_rates=48000:channel_layouts=stereo,volume=0.4[bgm];
[orig][bgm]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]
```

约束：

- 画面**不重编、不缩放**：`-c:v copy`。绝对不要套用 `buildStitchArgs`，它会把画面 scale+pad 到 1280×720（`clip-compose.ts:195`）。
- `-t` 是输出选项，放在 `-map` 后、编码参数前；不要依赖 `-shortest`。
- `replace` 或视频无音频时绝不引用 `[0:a]`。
- `normalize=0` 必须显式写出，否则 ffmpeg 默认 normalize 会改变“原声 100%、配乐 40%”的实际响度关系。
- `alimiter` 缺失时把同一位置换成单段 `volume=0.9`。执行层只在 stderr 明确是 `No such filter: 'alimiter'` 时重建 argv 重试一次，并在诊断里说明；其他编码错误不伪装成可重试。
- 输出永远是新 mp4，不写回输入。输出必须再 ffprobe：有时长、有音频流；时长与源视频差值 ≤0.2s 才算成功。

发布产物：**不要直接复用 `ClipComposer.publish`**。它把 `aspectRatio` 写死 `'16:9'`、`resolution` 写死 `1280x720`（`clip-compose.ts:447`）。两条路任选一条：

1. 给 `publish` 入参加可选 `aspectRatio/resolution`（默认维持现值，拼接行为不变）；或
2. 抽一个更小的 `publishVideoBytes()`，拼接和配乐都调它。

产物元数据：`mode: 'compose'`（见 §3 第 11 条的已知显示债务）、`model: 'ffmpeg'`、`seconds` 用实测时长、`resolution` 用源视频实测 `宽x高`；`aspectRatio` 用旋转后的显示宽高约分成 `16:9`/`9:16` 一类比例，无法约分时用两位小数比值；`prompt` 写清“配乐合成”。`appendVideoHistory` 会自己抽海报帧，不用额外处理。

可测性：路由依赖里加一个可选的 `bgmMixer`，smoke 测试注入假的实现来验“路由确实调了它、错误码正确”；真实 ffmpeg 只作为本机额外验证（`FFMPEG_PATH`/`FFPROBE_PATH` 是现成替换入口）。

失败必须保留具体 ffmpeg/ffprobe stderr 尾部（`tail()`），但不要泄露本机绝对路径以外的敏感信息。

#### 客户端合成状态与回画布

音乐完成且 request/history 带 `targetVideo` 时，结果显示：

- 「试听配乐」
- 「保留原声合成 · 免费」
- 「替换原声合成 · 免费」

点击后进入本地 `mixing` 状态；这不是上游任务，不要把它画成模型生成进度。状态按 `taskId/entryId + mode` 记，不要做成全局一个布尔：同一条配乐两个按钮要各自独立。合成成功后两个按钮仍然可用（免费，用户可能先试 `mix` 再换 `replace`），只在各自请求飞行中禁用。

交互状态必须按这张表实现，不要只写“成功 toast”：

| 状态 | 用户看到 | 可用动作 |
|---|---|---|
| 刚进 video-bgm | 来源视频 chip、节点记录时长、价格、免费预检说明 | 编辑提示词、提交、离开玩法 |
| 提交中/preflight | “正在免费检查视频与本地合成工具” | 等待；不重复提交 |
| preflight 失败 | 明确失败原因与“未产生费用” | 修正后重试；不扣费 |
| 上游生成中 | 排队/生成中/等待秒数 | 取消；不伪造细分阶段 |
| 生成完成未合成 | 音频播放器、两个免费合成按钮 | 试听、重新生成、合成 |
| 本地合成中 | “本地合成中”，对应按钮禁用 | 等待；另一个模式不并发 |
| 合成失败 | “配乐已生成，合成失败”+ 可辨步骤 | 免费重试，不要求重新生成 |
| 合成成功 | 新视频历史/画布节点提示 | 播放新视频、再试另一种模式 |
| 目标画布缺失 | “视频已保存到视频历史，但原画布不存在” | 打开视频历史；不误投其他画布 |

成功：

- 刷新视频历史；
- 如果 target 有 `canvasId`，把新视频放回**那张画布**，不是当前碰巧打开的画布；
- 不清除原音乐历史。

回画布必须一次性闭合，不然会落到错误画布：

1. 扩展 `CanvasImportRequest` 的 video 分支，加可选 `canvasId`。
2. parent 同时设置 `openCanvasId=target.canvasId` 与 `canvasImportRequest={source:'video',canvasId,...}`。
3. `CanvasWorkspace` 的 video import 分支在 request 带 `canvasId` 且当前 `document.id` 不等于它时**不处理也不消费**；等 open effect 切到目标画布后再处理。
4. 如果目标画布已删除/打不开，清理 request，提示“视频已保存到视频历史，但原画布不存在”，不要落到别的画布。

失败：

- 明确显示“配乐已生成，合成失败”，保留重试按钮；
- 不要让用户以为需要重新付费生成音乐。
- 如果音乐本身带 `resultHistoryError`（音频没有写进本地历史），合成按钮不伪装可用：显示“本地保存失败，暂不能合成”，保留播放/下载已有结果；这是磁盘/持久化故障，不引导用户重复付费。

产物在视频历史/画布徽标里会显示「拼接合成」（`video.mode.compose`）。这是 §3 第 11 条记录的已知债务，首版接受，不要临时改 `VideoMode`。

## 5. 开发顺序和文件边界

按这个顺序做，每一片独立可测试、可提交。

### 5.0 每个 slice 都绕不开的四个接缝

它们不属于任何单一 slice，但漏掉任何一个都会出现“平时全绿、某个场景全坏”：

1. **`parseMusicRequest`（`src/routes.ts:1060`）**：逐字段白名单。任何新协议字段（`sourceEntryId`、`targetVideo`）和新的 `play` 值（`video-bgm`，第 1063 行的兜底会把它变成 `song`）都要在这里放行。
2. **`src/index.ts`**：宿主对外的导出面，也是 smoke 套件唯一的取数口（`scripts/smoke-*.mjs` 一律 `import('../lib/index.js')`）。新增的可测纯函数、`createClipBgmMixer` 一类构造器必须在这里导出；要让路由能注入假实现，注入点也在这一层（参考 `composer: createClipComposer()`，约 878 行）。
3. **画布视频入口是一组，不是一个文件**：hover toolbar 在 `src/client/canvas/node-body.tsx`，右键菜单在 `src/client/canvas/context-menu.tsx`，动作集合分别在 `NodeBodyActions` / `CanvasContextMenuActions`，实现都在 `CanvasWorkspace.tsx` 的 memo 里。只说“加按钮”会漏掉动作类型或 parent callback。
4. **`src/client/locales.ts` 的三张表**：`zh` / `en` / `ru`（第 5、2038、4054 行起）。新增文案三处都要有；`en`/`ru` 不许留空。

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

测试写进 `scripts/smoke-music.mjs`，**不新增脚本**：它已经有 `makeRoutes({ music: ... })` 的注入式路由测试（M6 那条 range 检查就是），加一个 `canvas: { putFile }` 假件即可覆盖“调了 `putFile`、错误码正确、asset 形状正确”。§6.1 与 §7 点名的 `scripts/smoke-canvas-video.mjs` 不属于这一片。

先写失败测试：music import 调 `putFile`、缺 entry/缺音频/不支持文件资产的错误。客户端请求形状在 `smoke-panel-interactions.mjs` 里断言（Slice A 先加 stub，A~D 期间复用）。

### Slice B：版本链

主要文件：

- `src/protocol.ts`
- `src/routes.ts`（`parseMusicRequest` 放行 `sourceEntryId`）
- `src/music-store.ts`
- `src/music-task-queue.ts`
- `src/client/MusicPanel.tsx`
- `src/client/locales.ts`
- `scripts/smoke-music.mjs`

先写失败测试：parent/root/generation 计算、pending 恢复不丢 `sourceEntryId`、手工输入无来源、parent 被淘汰不报错。

### Slice C：video-bgm 生成表单

主要文件：

- `src/music-model-catalog.ts`
- `src/protocol.ts`（`MusicVideoTarget`、request/history 字段）
- `src/routes.ts`（`parseMusicRequest` 放行 `play: 'video-bgm'` 与 `targetVideo`；提交前调用 probe/preflight）
- `src/clip-bgm.ts`（先落 probe 半层；Slice D 再补 mix）
- `src/index.ts`（导出 probe/mixer seam，接入路由依赖）
- `src/music-store.ts` + `src/music-task-queue.ts`（`targetVideo` 进 pending、恢复与历史）
- `src/client/ImageGenPanel.tsx`
- `src/client/MusicPanel.tsx`
- `src/client/CanvasWorkspace.tsx`
- `src/client/canvas/node-body.tsx`
- `src/client/canvas/context-menu.tsx`
- `src/client/locales.ts`
- `scripts/smoke-music.mjs`

先写失败测试：`video-bgm` 不再被通用预留文案拒绝；缺 target 仍拒绝；probe 实测 >300s 拒绝且不进入队列；probe/工具缺失时不收费；<5s 按 5s 生成但 target 保留真实视频时长；body 走 ACE-Step `t2m` 并携带目标 `audio_duration`；`parseMusicRequest` 不再把 `video-bgm` 改写成 `song`；pending 往返后 `targetVideo` 仍在；完成落库后 `MusicHistoryEntry.targetVideo` 仍在。

### Slice D：ffmpeg 合成

主要文件：

- `src/clip-bgm.ts`（在 Slice C 的 probe 半层上补 mix）
- `src/clip-compose.ts`（抽出可共用的 URL→本地文件解析；必要时给 `publish` 加尺寸入参）
- `src/routes.ts`
- `src/index.ts`（导出纯函数/构造器，接上路由注入）
- `src/client/api.ts`
- `src/client/MusicPanel.tsx`
- `src/client/ImageGenPanel.tsx`
- `src/client/locales.ts`
- `scripts/smoke-bgm.mjs`（新增）

先写纯函数测试（argv 断言），再写路由测试（注入假 `bgmMixer`）。不要让离线测试依赖机器上真的装了 ffmpeg；真实 ffmpeg 只作为本机额外验证。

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
4. 音乐短于视频（以 ffprobe 实测音乐时长判断）：循环并 trim 到视频时长。
5. 音乐长于视频：trim 到视频时长。
6. 输出为空/ ffmpeg 非零退出：错误可辨。
7. 不写回输入文件，也不覆盖源视频文件。
8. 产物进视频历史并返回 served URL。
9. argv 里没有 `scale`/`pad`，画面是 `-c:v copy`（分辨率不被改变）。
10. 产物元数据的 `resolution`/`aspectRatio` 取自**源视频**，不是硬编码的 1280×720。
11. 缺 ffmpeg/ffprobe 时返回 `bgm-tools-missing`，不是抛裸异常；提交前 preflight 也不会进入计费队列。
12. argv 精确顺序符合 §4.3：`-stream_loop -1` 只作用于音乐输入、`-t` 在输出侧、`-map 0:v:0` 与 `-map [aout]` 都存在。
13. `mix` 滤镜里音乐先 `atrim/asetpts` 再 `volume=0.4`，`amix` 用 `duration=longest` 且 `normalize=0`；`alimiter` 缺失时的降级可辨。
14. `canCopyVideoToMp4` 对 h264/mp4、hevc/mov 返回 true，对 vp9/webm、av1/mkv 返回 false。

### 6.2 交互测试

这一套（`scripts/smoke-panel-interactions.mjs`）目前**没有任何 music 覆盖**，而它驱动的是 `lib/client.js` 构建产物：先 `pnpm build`，再给它补上 `music/tasks/*`、`music/history/*`、`music/canvas-import`、`music/mix-video`、`video/history/*` 的 fetch stub。

至少增加：

1. 音乐历史点「放到画布」后，parent 切到 canvas 且 import request 只处理一次。
2. 改谱提交会带 `sourceEntryId`。
3. 历史音频点「改编它」后提交会带同一个 `sourceEntryId`。
4. 视频节点 hover toolbar 点「配乐」后，音乐面板进入 `video-bgm`；右键菜单的同一入口也走同一个 parent callback。表单不显示歌词编辑器/成曲档，且标题/按钮文案不是“写歌”那套；无 target 时该玩法只显示“从画布视频节点发起”的提示态。
5. 来源芯片显示视频标题与节点记录时长；preflight 失败时不产生上游音乐任务，用户看到“未收费”的明确错误。
6. 完成后出现两个合成按钮；点击后对应按钮禁用，失败可重试；合成成功不会清掉音乐历史。
7. 宿主重启且任务完成后，从历史里的这条配乐仍能看到合成入口。
8. 主 UI 仍没有模型下拉，用户文案仍不出现模型名。

### 6.3 真实网关验收（需要用户另行批准付款）

N1/N2 不需要真实付款。N3 只需要一条低成本验收：

- 用画布已有 5–15 秒视频；
- 生成一次 `video-bgm`，预计 ¥0.8；
- 记录生成音乐的实际时长；即使它不精确等于目标，本地 loop/trim 后的视频也必须与源视频时长一致；
- 本地合成免费；
- 检查输出视频时长与源视频一致、音频存在、画面可播放、分辨率未被改变；
- 检查 preflight 确实发生在付费前（可用手工构造一个不可解析 URL 验证它不产生任务）。

未获用户明确批准前不要跑真实付款。

### 6.4 视觉验收

在能拿到 DSH theme tokens 的机器上跑：

```bash
DSH_ASAR_DIR=/tmp/dshnative/dsh/node_modules node scripts/verify-native-ui.mjs
```

里面那个环境变量在这台开发机上可以省略：脚本自己会去试 `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules`（`scripts/verify-native-ui.mjs:39`）。它属于 `pnpm test` 链的一环，读不到 DSH 安装时会**显式 skip**，不会假通过。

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
- [ ] `parseMusicRequest` 之后 `sourceEntryId` 仍在（不只是客户端发了）。
- [ ] 重启恢复后版本链不丢。
- [ ] parent 因历史淘汰不存在时，新作品正常落库，且详情里不出现点了会报错的“上一版”。

### N3 给视频配乐

- [ ] 画布视频节点 hover toolbar 能进入 `video-bgm` 流程；右键菜单入口也存在，并复用同一 action。
- [ ] 用户看到来源视频、目标时长、免费预检说明和预计 ¥0.8。
- [ ] 提交前宿主解析视频并 ffprobe；probe 失败、视频不存在、超过 300s、ffmpeg/ffprobe 缺失时都不会进入计费队列。
- [ ] 生成时长由宿主实测时长决定，不信客户端声明；<5s 视频按 5s 生成并在合成时裁回真实长度。
- [ ] 生成 body 是 ACE-Step `t2m` 并携带目标 `audio_duration`，不带歌词/ABC/reference audio；产出偏长/偏短由本地 trim/loop 对齐，不向用户承诺毫秒级生成等长。
- [ ] `parseMusicRequest` 之后 `play` 仍是 `video-bgm`（没有被兜底改写成 `song`），`targetVideo` 仍在。
- [ ] 任务在宿主重启后才完成时，结果卡仍有试听与两个合成按钮（`targetVideo` 随 pending 往返存活）。
- [ ] 宿主重启且任务完成后，音乐历史里这条配乐仍保留 `targetVideo`，仍可继续免费合成。
- [ ] 完成后可以试听，且必须显式点击才合成。
- [ ] `mix` 输出保留原声并混入配乐；`replace` 输出替换原声。
- [ ] 输出时长与源视频一致（允许 ffmpeg 容器层小误差，验收阈值 ≤0.2s）。
- [ ] 输出分辨率与源视频一致（画面 `-c:v copy`，没有被 scale/pad 到 1280×720）。
- [ ] 视频历史的 `resolution/aspectRatio` 与源视频实测宽高一致。
- [ ] 输出是一条新视频历史/原画布的新视频节点，不覆盖源视频，也不删源视频历史；目标画布不存在时不会落到别的画布。
- [ ] 合成失败不会让音乐看起来丢失，也不会要求重新付费；错误里能看出是哪一步失败（工具缺失/探测/编码/发布）。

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
7. **`parseMusicRequest` 是隐形开关。** 新字段没进白名单不会报错，只会在运行时缺失——这是本任务里最容易“写了但没生效”的一处。
8. **画布视频有两套入口，不要二选一漏掉。** hover toolbar 在 `src/client/canvas/node-body.tsx`，右键菜单在 `src/client/canvas/context-menu.tsx`；两边都必须经 `CanvasWorkspace` 汇到同一个 parent callback。
9. **合成产物不要走 `buildStitchArgs` 或写死尺寸的 `publish`。** 画面必须保持源分辨率；元数据也必须说真话。

## 9. 完成定义汇报格式

下一位 Agent 完成后，汇报必须包含：

1. 每个 slice 的 commit hash。
2. 每条验收命令的退出码。
3. 是否跑过真实 ¥0.8 video-bgm；没跑要明说“未做真实付款验收”。
4. ffmpeg 合成输出的 ffprobe 结果：时长、视频流、音频流。
5. 工作区 `git status` 是否干净。
6. 仍未覆盖的风险，不要只写“全部完成”。
7. 本文与代码不符的地方（行号漂移、描述过期、你改了判断的地方）。这份文档是交接件，你踩过的坑不写回来，下一个人会重踩一遍。

## 10. 实施记录（1.35.0-suanli.3）

### 10.0 验收结论

> **N1–N3 工程实现验收通过；真实 ACE-Step video-bgm 网关验收通过（2026-11-29，共 4 次真实提交 ¥3.2，覆盖 3.2/8/299/300 秒与 301 秒拒绝）。**

验收覆盖：音乐放进画布、版本链、画布视频进 video-bgm、付费前预检（工具齐备性 + 实测时长 + 编码闸门）、ACE-Step 请求形状、`targetVideo` 在 pending/重启/历史里的持久化、本地混音与替换、产物回视频历史与原画布、交互回归、打包闸门，以及**一次真实付费的端到端链路**（见 §10.3）。**未覆盖**：5 秒下限与 300 秒上限这两个边界上的上游行为、HEVC 成片在各浏览器平台的可播放性。

### 10.1 提交

| Slice | commit | 内容 |
|---|---|---|
| A | `0c311ee` | 音乐历史一键放到画布（路由 + 客户端 import 分支 + smoke-music M8） |
| B | `67797c2` | 版本链（parent/root/generation、pending 往返、面板版次 UI、M9/M10） |
| C | `6b5bdec` | video-bgm 表单与付费前预检（`clip-bgm` probe 半层、两个入口、M11） |
| D | `b7f0e96` | 本地合成（`mixVideo` 路由、`publishVideoBytes`、合成 UI、`smoke-bgm.mjs`） |
| E | `68d9ada`、`3b48bc7` | 交互级回归（`smoke-panel-interactions.mjs` 的 M1–M5）、两个入口与 pending targetVideo 的断言加固、版本号/CHANGELOG/发行说明 |

### 10.2 与本文的偏差（都是有意为之）

1. **目标时长取整数秒**：本文写 `max(5, ceil(实测×10)/10)`，实现是 `max(5, ceil(实测))`。理由：ACE-Step 的 `audio_duration` 只有整数证据（15/30），而本地 `atrim`/`-stream_loop` 本来就吸收余量，发小数没有收益、只有未知风险。
2. **retry 也跑付费前预检，并且用重测后的 request**：本文只要求在 `submit` 前检查。重试是第二次付费，视频可能已经不在、ffmpeg 可能已卸载，所以 `MUSIC_API.retry` 走同一个 `prepareVideoScore`；失败直接返回错误码而不入队，成功则把重新测量过的 request 交给 `MusicTaskQueue.retry(id, alternate, prepared)`——不是只当闸门，否则重试会按上次的旧时长收费。
3. **合成产物写 `canvas.canvasId`，不写 `nodeId`**：`claimableClips` 会按 `entry.canvas.nodeId` 精确认领，写进源节点 id 等于声明"这条新片属于源节点"。产物只记画布归属，并给 `prompt` 一个 `配乐合成 · …` 前缀，让"无 nodeId 时的四字段兜底"不易误配。
4. **没有单独的「试听配乐」按钮**：结果区本来就有播放器（`<audio controls>`），再放一个只会重复。合成区块直接给两个合成按钮。
5. **`MusicPanel` 内部保留一份 `bgmTarget`**：parent 的 `videoTarget` 仍是一次性语义（返回音乐页不会莫名停在 video-bgm），但表单在打开期间需要来源，所以 adopt 之后存在面板自己的 state 里，切到别的玩法才清空。`editTaskParams` 也会把它恢复，否则"修改参数重试"会因缺 target 被宿主拒绝。
6. **测试落点**：N1 的客户端请求形状没有单独新建脚本，按本文允许的"等价 harness"写进 `smoke-panel-interactions.mjs`；`verify-script-entries` 认的是 package.json 里真实执行的命令，新增的只有 `smoke-bgm.mjs`。
7. **`publish` 采用第二条路**：没有给 `ClipComposer.publish` 加参数，而是抽出 `publishVideoBytes()`，拼接与配乐共用；拼接的 16:9 / 1280×720 行为不变。
8. **付费前检查的是"完整合成能力"，不是"能不能 probe"**：`prepareVideoScore` 先要求 `bgm.available()`（ffmpeg 与 ffprobe 都在）再 probe。只查 ffprobe 会出现"检查通过 → 收钱 → 出曲 → 合成时才报缺 ffmpeg"，正是本文 §4.3 第 3 条要避免的情况。M11 用"probe 成功但 `available()` 为 false"的假件盯着这一条。

### 10.3 验收结果

| 命令 | 结果 |
|---|---|
| `pnpm typecheck` | 通过 |
| `pnpm build` | 通过 |
| `node scripts/smoke-music.mjs` | 13 项通过（新增 M8 画布导入、M9 版本链、M10 pending 往返、M11 付费前预检） |
| `node scripts/smoke-bgm.mjs` | 13 项通过（argv 逐项断言 + 注入假 mixer 的路由检查 + 工具查找自愈） |
| `node scripts/smoke-panel-interactions.mjs` | P0–P13 + M1–M7 全通过（M6 竖屏节点比例、M7 目标画布已删除） |
| `pnpm test` | 全量通过（879 个 PASS，0 FAIL；含 `smoke-panel-interactions` 的 P0–P13 + M1–M5） |
| `node scripts/verify-pack.mjs` | 通过；产物 `q253595422-dsh-imagegen-video-1.35.0-suanli.3.tgz`，`package.json` 与 `PLUGIN_VERSION` 一致、发行说明在包内 |
| 真实 ffmpeg（本机 8.1.2，额外验证，非必跑） | 3s 有声视频 `mix` → 3.00s / 640×360 / h264+aac；2.4s 竖屏 `replace` → 2.40s / 360×640；1s 配乐循环填满 3s |

**真实付费验收（2026-11-29，1 次提交，¥0.8）**：数据根用临时目录，不写用户库。

| 环节 | 实测结果 |
|---|---|
| 提交（`MUSIC_API.submit`） | `play=video-bgm`、`priceCny=0.8`、`durationMode=exact`、目标 `durationSeconds=8`（源视频 ffprobe 实测 8.000s，向上取整） |
| 上游生成 | 18 秒完成，`model=ace-step`；产物 **8.000s** MP3 2ch —— 整数目标时长被精确执行（这条以前只有 15s cover 的间接证据） |
| 本地 `mix` | 8.000s / h264 640×360 / aac 2ch，与源视频漂移 **0.000s** |
| 本地 `replace` | 8.000s / h264 640×360 / aac 2ch，漂移 **0.000s** |
| 视频历史元数据 | `resolution=640x360`、`aspectRatio=16:9`、`mode=compose`、`seconds=8`（不是 1280×720） |
| 音轨内容（随后用合成信号做的免费实验，440Hz 原声 vs 880Hz 配乐） | 源片 440Hz −21.1dB / 880Hz −51.5dB；`mix` 440Hz −23.7dB + 880Hz −31.6dB（配乐约低 8dB ≈ 0.4 增益）；`replace` 880Hz −24.1dB、440Hz −48.5dB（原声已去掉） |

音轨内容那一项是离线复现的：容器与流信息只能证明"有声轨"，不能证明"配乐真的进了音轨"，所以另用两条已知频率的信号跑真实 ffmpeg 合成，再看各频段电平。

**时长边界的真实付费验收（同日，另 3 次提交，共 ¥2.4；其中 1 次是 301s 的免费拒绝）**：

| 用例 | 源视频实测 | 宿主计划目标 | ACE-Step 实际返回 | 本地合成输出 | 结论 |
|---|---|---|---|---|---|
| 5 秒下限 | 3.200s | 5（`max(5, ceil(3.2))`；`targetVideo` 仍记 3.2） | 5.12s | 3.200s（漂移 0） | 下限生效；上游对 5s 目标多给了 0.12s，**本地 `atrim` 把它裁回真实长度**——这正是"不向用户承诺毫秒级等长"的依据 |
| 接近上限 | 299.000s | 299（向上取整后正好） | **299.000s** | 299.000s（漂移 0） | 300 秒以内整曲可行；45 秒完成，未触发任何重试 |
| 正好上限 | 300.000s | 300（`>300` 才拒） | **300.000s** | 300.000s（漂移 0） | 上限那一档精确贴合；50 秒完成 |
| 超上限拒绝 | 301.000s | —（不提交） | — | — | 真实 ffprobe 路径直接返回 `video-too-long`，**不入队、不收费** |

两个用例各自的合成产物都是 h264 640×360 + aac 2ch、`resolution/aspectRatio` 写 640x360 / 16:9。

### 10.4 剩余风险

1. **HEVC 直接拷贝合成**：门禁按本文放行 h264/hevc，但浏览器能否播放取决于平台解码支持（Chrome 在部分平台不支持 mp4 里的 HEVC）。用户可能拿到一条"合成成功、面板里放不出来"的视频。
2. **`mode: 'compose'` 的显示债务**：合成产物在视频历史与画布徽标里显示「拼接合成」（§3 第 11 条）。
3. **时长边界已全部实测**：3.2s（下限抬到 5s，上游 5.12s，本地裁回 3.2s）、8s、299s、300s 都是真实提交，299/300 返回长度精确；301s 在真实 ffprobe 路径上被免费拒绝。剩下的是"上游对非整数目标（如 7.4s）的贴合度"——本插件从不发非整数，测它没有产品意义。
4. **未做自由配对**：合成只能对"这条配乐当初为哪段视频写的"生效（§3 第 10 条），这是范围决定。
5. **工具的查找结果**：`createClipBgmMixer` 现在只缓存"两个工具都找到"的成功结果，半找全/空结果会在下次调用重新解析——用户装完 ffmpeg 可以不重启宿主直接重试；反向（装完后又被删）由 spawn 失败兜住：那次报 `bgm-tools-missing` 并清掉缓存，下一次重新判断。`createClipComposer`（拼接）仍是旧的全量缓存，方向安全但需要重启，未改。
6. **竖屏片段的节点外形已修**：以前任何来源的成片节点都按 16:9 建（`addClipNode` 的固定 footprint），竖屏片段被裁在一个横向卡片里。现在节点在 `loadedmetadata` 时按画面真实比例自重一次（`clipNodeSize` + `fitClipNodeToVideo`），且**只对仍是默认尺寸的节点生效**——用户拖过的大小、composer 自己选的尺寸都不动。已发布的旧画布里那些 240×160 的节点不会被改写。
