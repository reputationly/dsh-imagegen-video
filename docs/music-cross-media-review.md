# 音乐跨媒介：代码走读与复查记录

> 对应实现：`docs/music-cross-media-plan.md`（设计与验收依据）。本文只回答两件事：**代码在哪、一次请求怎么走**；以及这次复查又发现了什么。
>
> 仓库：`dsh-imagegen-video`，分支 `suanli/creative`，版本 `1.35.0-suanli.3`。

## 0. 提交

| commit | 内容 |
|---|---|
| `0c311ee` | N1 音乐历史 → 画布 |
| `67797c2` | N2 版本链 |
| `6b5bdec` | N3 前半：video-bgm 表单 + 付费前预检 |
| `b7f0e96` | N3 后半：本地合成 + 回画布 |
| `68d9ada` `3b48bc7` | 交互级回归、版本号/发行说明 |
| `c16294e` | 付费前要求完整合成能力；`PLUGIN_VERSION` 跟上 |
| `cddeb70` | 竖屏节点比例、目标画布已删除的测试、工具查找自愈 |
| `0a89138` `11b66b6` `02bee68` `1b1deb7` | 真实验收与边界记录（4 次提交 ¥3.2） |
| 本文所在提交 | 走读记录 + `isMissingToolFailure` 修复 |

## 1. 三条链的代码路径

### N1：音乐历史 → 画布音频节点

```text
MusicPanel 历史卡片/详情「放到画布」
  → ImageGenPanel.addMusicToCanvas()            // 设 canvasImportRequest={source:'music',entryId} + 切 workspace='canvas'
  → CanvasWorkspace 的 import effect            // 幂等键 music:<entryId>；document 未加载时先等
  → api.musicCanvasImport(entryId)              // POST MUSIC_API.canvasImport
  → routes: canvasImport 路由                   // music.list → audios[0] → music.readFile → fs.readFile
       → canvas.putFile({ origin:'generated', originId:entry.id })   // 真 MIME，名字带真实后缀
  → 返回 CanvasAssetRef → placeNewNode(createFileNode(asset))        // 普通文件节点，可播放
```

要点：宿主复制字节（画布资产内容寻址、能随 bundle 走），音乐历史 30 条上限淘汰后画布不受影响；无文件资产后端时按名字拒绝 `canvas-files-unsupported`。

### N2：版本链

```text
MusicPanel: loadScoreForEditing / useEntryAsReference  // setPlay + setSourceEntryId(entry.id)
  → draft 带 sourceEntryId                              // 切玩法时清空：绑点击，不绑内容相似度
  → parseMusicRequest 放行 sourceEntryId                // routes.ts 的逐字段白名单
  → 未完成任务: pending 镜像/恢复 也带 sourceEntryId      // 重启后落库才不丢链
  → runtime.runMusic → appendMusicHistory
       source 命中 → parentId / rootId = parent.rootId ?? parent.id / generation = (parent.generation ?? 1) + 1
       来源已被淘汰 → 当无来源，音频照常落库
```

读侧：历史卡片 `generation > 1` 显示 `v2`；详情给版次、同系列数量、「上一版」（parent 不在历史里就不显示）。

### N3a：给画布上的成片配乐（付费前检查）

```text
视频节点 hover toolbar（node-body）/ 右键菜单（context-menu）
  → 同一个 CanvasWorkspace.requestVideoBgm(node)        // 两条入口共用一处实现
  → ImageGenPanel.openVideoBgm(target) → 切 workspace='music'
  → MusicPanel 消费一次 target（parent 的是一次性的，面板自己留一份 bgmTarget）
  → POST MUSIC_API.submit
  → routes: prepareVideoScore()
       1) bgm.available()      // ffmpeg 与 ffprobe 都在——只查 ffprobe 会"检查通过→收钱→合成时才发现没 ffmpeg"
       2) bgm.probe(url)       // 只认本机视频库两种 URL；ffprobe 实测时长/音轨/宽高/codec/容器
       3) planVideoBgm()       // >300s 拒；codec/容器不能 copy 进 mp4 拒；目标 = max(5, ceil(实测))
  → request.durationSeconds=目标、durationMode=exact、targetVideo.durationSeconds=实测
  → 入队 → ACE-Step t2m + audio_duration（无歌词/ABC/参考音频）
  → 落库时 MusicHistoryEntry 也带 targetVideo（重启后仍可免费合成）
```

`retry` 走同一个 `prepareVideoScore`，并把重测后的 request 交给 `MusicTaskQueue.retry(id, alternate, prepared)`——重试按视频现在的真实时长计费。

### N3b：本地合成（免费）

```text
MusicPanel 结果区「保留原声合成 / 替换原声合成」
  → api.musicMixVideo(entryId, mode)                    // 只传配乐 id 与模式
  → routes: mixVideo
       music.list → entry.targetVideo（客户端不能指定视频）
       bgm.probe(目标) + bgm.probeAudioSeconds(音乐)     // 两边都实测，不信历史里的时长
       bgmDurationPlan()  → loop? trim? amix?
       bgm.render()       → ffmpeg: -c:v copy、-c:a aac、-t 实测时长、amix(normalize=0)+limiter
       输出再 ffprobe：必须有音轨、与源视频差 ≤0.2s，否则 bgm-encode-failed（不落库）
       publishVideoBytes()  → 视频历史新条目，resolution/aspectRatio 取源视频
  → 返回 { entryId, video } → MusicPanel.onVideoProduced
  → ImageGenPanel.acceptMixedVideo: 刷新视频历史 + openCanvasId=来源画布 + video import request
  → CanvasWorkspace: 目标画布不存在 → 明确提示、不落到别的画布
```

## 2. 文件地图

### 协议与路由

| 文件 | 关键符号 |
|---|---|
| `src/protocol.ts` | `MUSIC_API.canvasImport` / `MUSIC_API.mixVideo`、`MusicVideoTarget`、`MusicGenerateRequest.sourceEntryId` / `.targetVideo`、`MusicHistoryEntry.parentId/rootId/generation/targetVideo`、`PLUGIN_VERSION` |
| `src/routes.ts` | `prepareVideoScore`（付费前检查）、`parseMusicTarget`（target 白名单）、`parseMusicRequest`（放行 video-bgm / sourceEntryId / targetVideo）、`musicAssetName`、`MUSIC_API.canvasImport` 与 `MUSIC_API.mixVideo` 两条路由 |
| `src/music-model-catalog.ts` | `validateMusicIntent` 的 video-bgm 分支（结构性校验；不读文件、不跑进程） |
| `src/music-store.ts` | `appendMusicHistory` 的链计算与 `targetVideo` 落库；`PendingMusicTask.request` 的两个新字段 |
| `src/music-task-queue.ts` | pending 镜像/恢复两处；`retry(id, alternate, prepared)` |

### 本地媒体

| 文件 | 关键符号 |
|---|---|
| `src/clip-bgm.ts` | 纯：`parseProbeJson` / `canCopyVideoToMp4` / `planVideoBgm` / `bgmDurationPlan` / `buildBgmMixArgs` / `aspectRatioOf` / `isMissingToolFailure`；执行：`createClipBgmMixer`（probe / probeAudioSeconds / render） |
| `src/clip-compose.ts` | `resolveServedClip`（URL→本地文件，与拼接共用）、`publishVideoBytes`（几何变入参，拼接与配乐共用） |
| `src/video-tools.ts` | 复用，未改：`findTool` / `runProcess` / `tail` / `describeTools` |

### 客户端

| 文件 | 关键符号 |
|---|---|
| `src/client/MusicPanel.tsx` | `bgmTarget`（面板内的来源副本）、`selectedVersion`（版次/系列）、`mixScore`、视频配乐表单与来源芯片、结果区合成块、历史卡「放到画布」 |
| `src/client/CanvasWorkspace.tsx` | import effect 的 music / video 分支（含 `canvasId` 守卫与目标画布缺失提示）、`requestVideoBgm`、`fitClipNodeToVideo` |
| `src/client/ImageGenPanel.tsx` | `addMusicToCanvas`、`openVideoBgm`、`acceptMixedVideo`、`CanvasImportRequest` 三支 |
| `src/client/canvas/node-body.tsx` | 视频 hover toolbar 的「配乐」按钮、`onLoadedMetadata` → 比例自校 |
| `src/client/canvas/context-menu.tsx` | 右键菜单「配乐」（与 toolbar 同一个 action） |
| `src/client/canvas/node-model.ts` | `clipNodeSize`（保持画面比例的节点盒） |
| `src/client/api.ts` | `musicCanvasImport`、`musicMixVideo` |
| `src/client/locales.ts` | 新增文案 zh/en/ru 三表各一份 |

### 测试

| 文件 | 覆盖 |
|---|---|
| `scripts/smoke-music.mjs` | M8 画布导入、M9 版本链、M10 pending 往返（含 `targetVideo`）、M11 付费前预检与 retry 重测、M12 200 但实为网页的下载被拒 |
| `scripts/smoke-bgm.mjs`（新增） | B1–B13：argv 逐项、plan/格式闸门、路由与发布、工具自愈 |
| `scripts/smoke-panel-interactions.mjs` | M1 放到画布、M2 改谱/改编带来源、M3 两个合成按钮（失败重试/成功回画布）、M4 video-bgm 表单与来源、M5 无模型名、M6 竖屏节点比例、M7 目标画布已删除 |

## 3. 主干契约复核（不只到接缝）

新代码挂在既有主干上。下面这些是**逐行读过**的主干契约，以及它们对新代码的实际约束——只看自己改的那几个函数是看不出这些的。

### 3.1 音乐引擎 `music-engine.ts`

- 提交 `POST {apiUrl}/videos`，body 由 `musicTaskBody()` 生成：video-bgm 的 `t2m` + `audio_duration` 与我断言的完全同源。
- 轮询 `GET {apiUrl}/videos/{id}`，5 秒一次，**20 分钟**预算（`POLL_TIMEOUT_MS`），超时是 `poll-timeout`。
- 历史行里的 `duration` 来自 `durationOf(payload)`（读 `metadata.duration / audio_duration / audioDuration`，可能缺失）——这就是合成侧一律自己 ffprobe 的原因。
- `emitMusicSubmitted()` 在提交成功那一刻同步发出，**pending 镜像就在这里写**，靠 `signal` 找回本地任务。这解释了为什么 `MusicTaskQueue` 的 `run` 必须把 signal 透传；我第一版测试漏传时，pending 一行都没写，而 M10 正是盯着这一点。

### 3.2 画布资产库 `canvas-store.ts`

- `putFile → putAsset` 是内容寻址：同一段音频导入两次得到同一个 `assetId`，字节只有一份。
- `sweepAssets()` **只在删除画布时**跑（`remove()` 内），且"任一页面读不出来就整趟放弃"。
  - 对 N1 的含义：`放到画布` 是"宿主先写资产 → 客户端再放节点 → 自动保存"，这中间若删掉**别的**画布，新资产可能被当成无引用回收。窗口只有一次自动保存那么宽，而且所有资产路径（文件上传、图片导入）都是这个特性——既有行为，记风险不改法。
- `canvas-bundle` 的引用遍历读 `metadata.asset`，所以音频文件节点能被导出追踪 ✓。

### 3.3 视频库 `video-store.ts` / `gallery-store.ts`

- 文件名白名单正则接受 `prefix-N.ext`，`compose-mx1iss59-vuraoa-0.mp4` 这样的合成产物能直接被 `resolveServedClip` 读回。
- 路径穿越防护在 store 层（`readVideoFile` / `readGalleryVideo` 各自校验名字），我的路由不自己拼路径。
- `appendVideoHistory` 落盘后抽海报帧（`extractPoster`），300 秒产物也正常（真实付费跑验证过）。

### 3.4 渠道与凭据 `index.ts` / `gateway-catalog.ts`

- 渠道只有一个来源：宿主网关目录 + 凭据服务；`resolveApiKey` 每次提交现取——真实付费跑走的就是这条路径。
- **隐藏路由不核对目录里的 `musicModels`**：`routeMusic` 决定 `ace-step`，`runMusic` 只按 channelId 选渠道，不验证部署是否真有音乐能力。本部署目录里有（我查过 `/v1/ov/capabilities`），别的部署会在提交那一刻才失败。既有行为。

### 3.5 本次在主干上修的一处

`downloadAudio()` 原来只看 HTTP 状态与大小上限：网关返回 200 + HTML（错误 base URL、登录页）时会被当成 `.mp3` 落库——钱已经花了，用户拿到一个播放不出声的播放器，合成要到"读不到配乐时长"才炸。视频层本来就有 HTML 误判，音乐层没有。现在 `looksLikeDocument()` 拒绝 `<!doctype / <html / <?xml / {json` 开头的响应，报 `not-audio` 且不落库（`smoke-music` M12）。

## 4. 本次复查发现并修掉的问题（代码层）

1. **`runTool` 把「超时 / 取消」误报成「工具未安装」**：`runProcess` 的三种拒绝（启动失败、超时、abort）原来被一律映射成 `bgm-tools-missing` 并清空工具缓存——一次 10 分钟超时的合成会被说成"你没装 ffmpeg"，还顺手把好路径忘掉。现在只有 `could not start` 才算工具缺失（`isMissingToolFailure`，`smoke-bgm` B13 断言超时/取消不匹配）。
2. **下载体不做任何校验**（见 3.5）。

## 5. 仍然保留的取舍

1. **合成产物的视频 `mode` 仍是 `'compose'`**，视频历史/画布徽标显示「拼接合成」。早先记下的待定产品命名决定，未擅自改（加 `'bgm'` 字面量 + 3 条 locale 即可）。
2. **`createClipComposer`（拼接）的工具缓存仍是旧的全量缓存**：运行期装/卸 ffmpeg 要等重启才反映；失败方向安全（不收费）。
3. **不做自由配对**：合成只对"这条配乐当初为哪段视频写的"生效。
4. **HEVC 直接拷贝**：允许，但浏览器可播放性取决于平台。
5. **画布资产回收的窗口**（见 3.2）：既有特性，未改。

## 6. 验证

```bash
pnpm typecheck
pnpm build
node scripts/smoke-music.mjs
node scripts/smoke-bgm.mjs
node scripts/smoke-panel-interactions.mjs
node scripts/verify-pack.mjs
pnpm test
```
