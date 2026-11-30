# 「音乐」模块设计与验收方案

> 状态：音乐本体（写歌/配乐/改编/改谱）已实现；跨媒介部分（音乐进画布、版本链、给视频配乐与本地合成）也在 1.35.0-suanli.3 实现完毕。本文保留产品判断、实测证据与早期设计脉络；跨媒介片段的施工依据与实施记录见 [music-cross-media-plan.md](./music-cross-media-plan.md)。
>
> 网关模型：`music2`（YuE2）、`ace-step`（ACE-Step 1.5）、`minimax-music3`。

---

## 1. 产品判断

我的判断很明确：**音乐必须是顶层标签，不是生图里的一个子模式，也不是三个模型入口。**

原因有三点：

1. **产物不同**：音乐需要播放器、进度/波形、歌词、乐谱、音频历史，这些都不是图片/视频的表单能自然容纳的。
2. **创作流程不同**：图片是“提示词 → 图”；音乐是“想法 → 词 → 曲 → 改编/改谱 → 用到视频里”。它是一条持续编辑的链路。
3. **用户不该理解模型差异**：三个模型只在少数场景重合，其余都是能力约束。用户应该选择“我要做什么”，不是选择“我想用哪个引擎”。

因此最终形态是：

```text
创作插件顶层标签：… A+ · 音乐
音乐工作台内部：
  写歌 / 配乐 / 改编 / 改谱
```

“写词”不是一级玩法，而是“写歌”里的免费起手式；“给视频配乐”不是孤立玩法，而是“配乐”的一个精确时长场景和画布入口。

---

## 2. 范围与非目标

### 2.1 M1 必做

- 顶层「音乐」工作台
- 「写歌」完整闭环：一句话/风格 + 歌词 → 异步任务 → 播放器 → 历史
- 三引擎接入，但用户界面不出现模型选择器
- 标准/成曲两档；价格按最终路由动态展示
- AI 写词入口（宿主对话模型；M1 可先作为辅助生成，不做复杂多轮）
- 本地持久化音频、歌词、参数、谱、上游模型和任务 id
- 任务取消、重试、失败后可见错误
- 标准档 music2 返回 `score_abc` 时展示/下载乐谱

### 2.2 M2/M3 做

- 配乐：精确时长、BPM、调性、视频时长匹配
- 改编：上传/选择音频，ACE-Step 快速改编，YuE2 带谱改编
- 改谱重唱：ABC 编辑、校验、恢复原谱、重新渲染
- 画布音频节点、视频 BGM、MV 合成
- Agent 工具 `generate_music`

### 2.3 暂不做

- 局部重绘：ACE-Step repaint 实测没有证明“未改区间保持不变”，不能按这个承诺上线
- 卡拉 OK 逐字时间轴、分轨、RVC、MIDI 编辑、LoRA 训练
- “同 seed 逐字节复现”：实测不成立，只能承诺“同一谱/同一组参数再次渲染”
- 自动跨价格兜底：失败后不能直接替用户从 ¥0.12 换到 ¥0.8/¥3

---

## 3. 能力事实与路由原则

### 3.1 三个模型的分工

| 模型 | 产品角色 | 强项 | 限制 |
| --- | --- | --- | --- |
| `music2` / YuE2 | 标准创作引擎 | 便宜、快、48kHz/320kbps MP3、返回 ABC 谱、支持器乐和带谱改编 | 无精确时长、无 BPM/调性参数、歌词预算 600 CJK 等效单位 |
| `ace-step` / ACE-Step 1.5 | 精控与编辑引擎 | 精确时长、BPM、调性、演唱语言、cover strength、器乐 | MP3 128kbps，不返谱；repaint 暂未证实保上下文 |
| `minimax-music3` | 成曲档 | 长曲、WAV、大模型成品感 | 贵、必须有歌词、不能器乐、只能文生歌、无谱 |

注意：不要宣传“32kHz 比 48kHz 高保真”。Music3 的卖点是**长曲/完整度/WAV/成品感**，不是采样率优势。音质排序需要盲听验证。

### 3.2 路由表（M1 可执行版）

```text
写歌：
  if 用户选择「成曲」:
      minimax-music3
  elif 用户指定 BPM/调性/精确时长/演唱语言:
      ace-step
  else:
      music2

配乐（M2 完整开放）：
  if 精确时长/BPM/调性/匹配视频时长:
      ace-step
  else:
      music2

改编（M2）：
  if 用户要谱或要保留接近源曲长度:
      music2
  else:
      ace-step

改谱（M3）：
  music2
```

### 3.3 失败后的兜底原则

**不做静默跨价格兜底。**

任务失败后展示：

1. 重试原方案
2. 修改参数
3. 使用备用方案（显示新的预估价格，用户确认后才提交）

例如：标准 ¥0.12 失败后，可以展示“改用精控方案重试，预计 ¥0.8”；不能自动提交。

---

## 4. 信息架构

### 4.1 顶层位置

短期把「音乐」追加在现有顶部标签最后（A+ 后面）。这是实现上最稳的方式，因为当前 `ModuleTabs` 使用数字 index 映射，追加不会打乱已有工作区。

中长期，低频次标签清理后，音乐应前移为核心创作入口：

```text
创作 · 音乐 · 画布 · 画廊 · …
```

### 4.2 音乐工作台内部

采用三栏，但参考 YuE2-Studio 的“创建流 + 作品库 + 详情”节奏，而不是照搬其深色娱乐风。

```text
┌────────────────────────────────────────────────────────────────────┐
│ 顶部：创作插件 ModuleTabs ································ 音乐      │
├──────────────────┬──────────────────────────────┬──────────────────┤
│ 左栏：创作流程    │ 中栏：当前任务 / 结果舞台     │ 右栏：历史与详情  │
│                  │                              │                  │
│ 写歌             │ 生成中任务卡                  │ 最近作品          │
│ 配乐             │ 播放器 / 波形 / 歌词 / 乐谱   │ 试听 / 下载       │
│ 改编             │ 空态引导                      │ 以此再创作        │
│ 改谱             │                              │                  │
│                  │                              │                  │
│ 动态表单          │                              │                  │
│ 生成按钮（吸底）  │                              │                  │
└──────────────────┴──────────────────────────────┴──────────────────┘
```

左栏不是单纯表单，也不是单纯导航，而是“流程导航 + 当前玩法表单”：

1. 四个玩法按创作流程排列：写歌 → 配乐 → 改编 → 改谱
2. 当前玩法下方显示对应字段
3. 生成按钮吸底，始终可见
4. 历史在右栏，不挤占创作表单

---

## 5. 玩法与交互逻辑

## 5.1 写歌

### 用户路径

```text
输入一句话/风格
  → 可选：点“帮我写词”
  → 歌词填入编辑器，可修改
  → 选择标准/成曲
  → 看到预估价格
  → 生成
  → 中栏出现任务进度
  → 完成后自动播放/显示播放器
  → 可下载、收藏、复制歌词、查看谱、以此再创作
```

### 表单

- 创作想法 / 风格描述（必填）
- 歌词编辑器（标准档可空；成曲必填，若为空先引导 AI 写词）
- 段落标签 chips：`[Intro]` `[Verse]` `[Chorus]` `[Bridge]` `[Outro]`
- 档位：标准 / 成曲
- 高级（折叠）：seed、纯器乐（仅标准/精控路由可显示）、BPM/调性/精确时长（显示后路由到 ACE-Step）
- 生成按钮：`生成歌曲 · 预计 ¥X`

### 路由反馈

模型名不出现在主界面，但价格变化必须解释：

```text
预计 ¥0.8 · 因使用 BPM/精确时长控制
```

详情里可以查看上游模型和 task id，便于排查。

## 5.2 配乐

M1 只保留入口和禁用/预告态；M2 正式开放。

用户输入：

- 场景/情绪/乐器
- 时长要求：不限时长 / 精确时长
- 可选：匹配画布视频时长

路由：

- 精确控制 → ACE-Step
- 不限时长/省钱长配乐 → music2

## 5.3 改编

M2 开放。用户输入：

- 上传音频，或从历史作品选择
- 新风格
- 新歌词（可选）
- 改编方式：
  - 快速换风格（ACE-Step）
  - 保留旋律并带谱（music2）

不要按“源时长 >180s”做主路由。长音频应该提示截取片段，因为 YuE2 cover 源也有上限。

## 5.4 改谱

M3 开放。入口主要来自结果卡片：

```text
这首歌有谱 → 查看乐谱 → 编辑 ABC → 校验 → 重渲染
```

第一版不做完整五线谱编辑器。先做：

- ABC 文本编辑
- 恢复原谱
- 基本校验（X/K/M/L 头、明显格式错误）
- 下载 `.abc`
- 重渲染

后续再考虑五线谱或 piano-roll。

---

## 6. 视觉设计

### 6.1 参考 YuE2-Studio，学什么、不学什么

参考：

- 创建过程按阶段组织：风格 → 歌词 → 可选谱/高级 → 大按钮
- 歌词段落标签作为可点击 chips
- 作品列表突出标题、时长、来源徽章
- 详情区把歌词和乐谱作为一等资产
- “Use this score” 这种从结果继续创作的闭环

不照搬：

- 不照搬黑紫/粉色夜店视觉
- 不做 GPU 监控面板（云端用户不关心）
- 不做模型/运行时管理
- 不做 Winamp/MilkDrop 等桌面娱乐层

### 6.2 蒜狸小助手内视觉语言

- 使用现有 DSH UI primitives、`ModuleTabs`、`Select`、`SegmentedControl`、`Button`、卡片和滚动区样式
- 支持明暗主题；不新增硬编码黑底
- 强调层级靠字号、字重（≤500）和留白，不用大面积高饱和色
- 音乐标识使用 lucide 现有图标，优先 `Music` / `AudioLines` / `WandSparkles` / `FileMusic` 一类已存在图标；没有合适图标时用文本，不硬造复杂 SVG

### 6.3 结果舞台

完成态卡片结构：

```text
┌──────────────────────────────────────────────┐
│ 封面/音频图形占位       标题（可编辑/自动）     │
│                         00:53 · 标准 · ¥0.12  │
│ ▶  progress bar / waveform      下载  更多     │
│                                              │
│ [歌词] [乐谱] [参数]                          │
└──────────────────────────────────────────────┘
```

M1 可以先用原生 `<audio controls>` + 自进度条样式；波形是增强，不阻塞闭环。

### 6.4 动效

- 生成中：卡片显示阶段、百分比、已等待时间和取消按钮；可用细微波形/等宽条动画表达“音频生成中”
- 完成：任务卡自然替换为播放器，不弹跳布局
- 失败：保留卡片和错误信息，提供重试
- `prefers-reduced-motion` 时停止循环动画
- 不用 toast 表示长时间进度；进行中状态必须留在任务卡上

### 6.5 空态/错误态

- 空态：一句明确引导 + 一个主要动作，例如“从一句话开始写歌”
- 无歌词但选择成曲：不直接报错；引导“先帮我写词”
- 余额不足/上游失败：透传网关可读 message，保留重试入口
- 历史为空：不占大面积视觉重心，右栏显示轻量空态

---

## 7. 技术设计

### 7.1 宿主链路

复用视频链路四层结构：

| 层 | 新增/复用 |
| --- | --- |
| 协议 | `MUSIC_API`、`MusicGenerateRequest`、`MusicTask`、`MusicHistoryEntry` |
| 引擎 | `music-engine.ts`：提交、轮询、下载、三引擎 body 映射 |
| 队列 | `music-task-queue.ts`：恢复 pending、取消、重试 |
| 存储 | `music-store.ts`：`music/index.json` + `music/files/*` |
| 路由 | `routes.ts` 增加 `MUSIC_API.*` |
| 客户端 | `MusicPanel.tsx`、music API client、音乐历史 |
| 目录 | 能力目录可用时读取 `generate_music`；缺失时按固定清单兜底 |

### 7.2 请求映射

YuE2 / ACE-Step：

```json
{
  "model": "music2 或 ace-step",
  "prompt": "风格描述",
  "metadata": {
    "task_type": "t2m",
    "lyrics": "[Verse]\n..."
  }
}
```

Music3 必须反过来：

```json
{
  "model": "minimax-music3",
  "prompt": "[Verse]\n歌词",
  "metadata": {
    "task_type": "t2m",
    "instructions": "风格描述",
    "max_new_tokens": 1500
  }
}
```

必须显式传 `metadata.task_type`。否则 `music2` / `minimax-music3` 可能被推断成视频任务。

### 7.3 记录结构

```ts
interface MusicHistoryEntry {
  id: string
  createdAt: number
  play: 'song' | 'score' | 'cover' | 'video-bgm'
  tier?: 'standard' | 'master'
  title?: string
  prompt: string
  lyrics?: string
  model: string
  upstreamTaskId?: string
  params?: Record<string, unknown>
  scoreAbc?: string
  priceCny?: number
  audios: Array<{ file: string; mime: string; duration?: number }>
}
```

模型名只存详情和诊断，不作为主 UI 的组织维度。

### 7.4 文件与播放

- OBS 签名 URL 会过期，必须在任务完成后下载到本地
- `GET /api/dsh-imagegen/music/file/<name>` 复用 `serveClip` 的 Range/mime 逻辑
- mime：`audio/mpeg` / `audio/wav` / `audio/flac`

---

## 8. 测试方案

### 8.1 单元/脚本测试

新增 `scripts/smoke-music.mjs`，覆盖：

1. 路由决策表
   - 标准写歌 → music2
   - 成曲写歌 → minimax-music3
   - 指定 BPM/精确时长 → ace-step
   - 器乐永不路由 music3
2. 请求映射
   - music2/ace-step：prompt=风格、metadata.lyrics=歌词
   - music3：prompt=歌词、metadata.instructions=风格
   - 三者都显式带 `metadata.task_type`
3. 校验
   - 成曲无歌词时不直接付费提交：先免费补词并填入编辑器，用户确认后才提交
   - music2 歌词超 600 单位时前端/宿主提前拒绝
   - Music3 不接收纯器乐开关
4. 任务生命周期
   - submit → queued/running → success
   - failure 保留错误
   - cancel 只承诺取消排队任务
   - retry 生成新任务且保留原历史
5. 存储
   - 完成任务后音频落本地
   - history index 可恢复
   - mime/扩展名正确
   - Range 请求可 seek
6. UI 契约
   - 顶层存在「音乐」
   - 主界面没有模型下拉
   - 玩法顺序为写歌/配乐/改编/改谱
   - 标准/成曲只在写歌出现
   - 生成按钮显示动态预估价格

### 8.2 回归测试

必须跑：

```bash
pnpm typecheck
pnpm build
node scripts/smoke-music.mjs
node scripts/smoke-gateway-catalog.mjs
node scripts/smoke-video.mjs
node scripts/verify-ui-contracts.mjs
node scripts/smoke-panel-contracts.mjs
node scripts/smoke-panel-interactions.mjs
```

最终交付前跑完整 `pnpm test`。如果完整测试过长，至少保留以上定向测试并明确说明。

### 8.3 真实网关手工验证

不放进自动测试，避免自动扣费。使用 TEST222/正式助手凭据手动跑：

| 用例 | 预期 |
| --- | --- |
| 标准写歌（短歌词） | music2，返回 MP3 + score_abc |
| 成曲写歌 | music3，返回 WAV；无词时先写词 |
| 指定 BPM/时长 | ace-step，成品时长符合目标 |
| 余额不足 | 明确显示余额/额度错误，不显示 generic failure |
| 取消排队任务 | 本地状态取消；若上游已进入生成，如实提示不可取消 |

---

## 9. 实测证据摘要

2026-11-28 经 `POST /v1/videos` + `GET /v1/videos/{id}` 实测：

| 模型 | 结果 |
| --- | --- |
| music2 文生歌 | 37 秒出 53.8s MP3 320k/48kHz，返回 ABC 谱 |
| music2 改谱 | `Q:1/4=100 → 72`、`K:C → G` 后 30 秒完成 54.64s MP3，返回谱头同步变成 `Q=72/K:G`，证明引擎按回传 ABC 渲染 |
| music2 器乐 | 无歌词出 203.1s 器乐，价格低但不可精确控时长 |
| music2 cover | 15s 器乐参考音 37.8 秒完成，返回 90.80s MP3 和 242 字符 ABC 谱；协议可用，但本次短器乐源被扩展成长曲，不能宣传“必然贴近源长” |
| ace-step 文生歌 | 24 秒出 130s MP3 128k/48kHz |
| ace-step 时长 | `audio_duration=30` 成品精确 30.0s |
| ace-step cover | `audio_cover_strength=0.65` 被接受；15s 参考音 + `audio_duration=15` 成品精确 15.00s，且输出 hash 与输入不同 |
| ace-step repaint | 未改区间与原音频不相关，暂不承诺局部重绘 |
| minimax-music3 | 52 秒出 34.3s WAV；必须有词；器乐开关会被静默忽略 |


补充实测任务号：`task_MsyuCvtoNlX7hAaaaeYYy0amIdkVd1Yi`（music2 改谱）、`task_tbvqwsLKqZi7FYwjkOZ8KIe6Zydd7sap`（music2 cover）、`task_MLCldxTllYzJpHNJVPAFP3iwbKYGF0LH`（ace-step cover）。同时确认：`MusicModelConfig` 已配 `music2` 只能说明体验区/适配层认识它；`/v1/ov/capabilities` 是否报出还取决于 Hilo 音频目录是否登记 `music2`。

关键坑：

1. `metadata.task_type` 必须显式传
2. Music3 的 prompt/instructions 语义与另外两家相反
3. 三套时长语义不同：ACE 是精确目标，Music3 是上限，YuE2 由词/谱决定
4. Music3 的 `is_instrumental` 在 `/v1/videos` 链路不生效，UI 不能展示

---

## 10. 验收方案

### 10.1 功能验收

- [ ] 顶部标签出现「音乐」，可以进入独立工作台
- [ ] 音乐工作台主界面没有模型选择器
- [ ] 写歌可选择标准/成曲，且价格随路由动态变化
- [ ] 标准写歌能完成 submit → poll → 本地音频播放
- [ ] 成曲写歌在 Lyrics 为空时不会直接提交，会引导先写词
- [ ] 歌词、风格、谱、seed、上游模型、task id 都存入历史详情
- [ ] music2 有谱时可查看/下载 `.abc`
- [ ] 失败任务保留错误并支持重试
- [ ] 插件重启后 pending 任务能恢复轮询
- [ ] 音频文件本地可下载、可 seek

### 10.2 交互/视觉验收

- [ ] 左栏玩法顺序为写歌/配乐/改编/改谱
- [ ] 表单随玩法切换，不互相污染状态
- [ ] 生成按钮吸底且显示预估价格
- [ ] 生成中显示阶段、进度、等待时间和取消
- [ ] 完成后布局不跳动，播放器立即可用
- [ ] 歌词段落 chips 可插入编辑器
- [ ] 空态、加载态、失败态、禁用态、focus 态可见且不重叠
- [ ] 明暗主题均通过检查
- [ ] 窄宽度下表单、任务卡、历史不互相遮挡
- [ ] `prefers-reduced-motion` 下循环动效停止

### 10.3 成本与诚实性验收

- [ ] 主界面不暴露模型名，但每次都显示预估价格
- [ ] ¥3 成曲档提交前有明确确认
- [ ] 不自动跨价格兜底
- [ ] 不承诺局部重绘、不承诺逐字节复现
- [ ] Music3 器乐开关不出现
- [ ] 上游 task id 和模型名可在详情/诊断中查到

### 10.4 工程验收

- [ ] `pnpm typecheck` 通过
- [ ] `pnpm build` 通过
- [ ] `scripts/smoke-music.mjs` 通过
- [ ] 定向 UI/网关回归通过
- [ ] 不泄露 TEST222/MAAS key
- [ ] 无新增硬编码品牌色破坏明暗主题

---

## 11. 开发切片

### M1：写歌工作台

1. 协议/类型：`MUSIC_API`、request/task/history
2. 宿主：`music-engine`、store、queue、routes
3. 客户端：顶层音乐 workspace + 写歌表单 + 任务卡 + 播放器 + 历史
4. 路由：标准/成曲/精控参数三引擎映射
5. 测试：`smoke-music.mjs` + 类型/构建 + 定向回归

### M2：配乐与改编

- 配乐完整开放
- 音频上传/历史选择
- ACE-Step 快速改编、music2 带谱改编
- 画布“给视频配乐”入口

### M3：改谱闭环

- ABC 展示、编辑、校验、恢复原谱、重渲染
- 版本链：同一作品多个 take

### M4：跨媒介融合

- 画布音频节点
- 视频 BGM / MV
- 对话附件和 Agent 工具

---

## 12. 一句话标准

这个模块成功的标准不是“接入三个音乐模型”，而是：

> 用户从一句话开始写出歌，能继续改词、改谱、改编、配到视频里；整个过程不需要理解任何模型名，却始终清楚自己将花多少钱、得到什么能力。
