# 最终全量验收报告

- 验收时间：2026-12-20 00:19（Asia/Singapore）；补充：08:20（历史图片拖拽 + U11）、08:45（ace-music-flash 快成曲档）、11:05（恢复升级提醒 + U12 + 永久守卫）
- 版本：`@q253595422/dsh-imagegen-video@1.35.0-suanli.4`
- 基线：`fdf97ce`，所有改动仍在工作区（未提交、未安装）
- 结论：**全量自动化通过；实际构建的界面截图已完成；本轮发现并修复了 1 个界面裁切问题。**

## 自动化结果

| 命令 | 结果 |
| --- | --- |
| `pnpm test` | 退出码 0；82 条串联检查命令；日志中 946 条 PASS、0 条 FAIL |
| `pnpm run typecheck` | 退出码 0 |
| `pnpm run build` | 通过（包含在全量测试内；客户端与主包构建完成） |
| `pnpm studio:preview` | 通过；用于实拍的真实面板构建成功 |
| 无头 Chrome 实拍 | 13 张界面截图全部生成（1500×1000）；另汇总 1 张真实 MaaS 产物拼图 |

`pnpm test` 覆盖的内容包括：

- 仓库约束、脚本入口、测试隔离、构建、品牌与原生 UI 合同；
- 画布：几何、节点搜索、合并、对齐、图层、分组、连线角色、自动连线、视频节点、历史回画布、提案与智能体；
- 生图：网关目录、模型基线、MaaS 协议、精确生图 / 图片分层 / 提示词增强、电商、服饰、图转 PPT、GIF、历史、对比；
- 视频：文生视频、首尾帧、参考图、2K、RelayVSR 超分、分镜、导演台、合成、视频选择器、画布视频；
- 音频：音乐路由、歌词、BGM、语音、声音克隆、多角色对白、统一历史、音频节点拖入视频混音；
- 工作流：故事板、舞台 / 3D / 关键帧导出、分镜、选角、时间线、代码生成；
- 设置与连接：MaaS 渠道、模型迁移、上游诊断、局域网鉴权；
- UI 合同与交互：`verify-ui-contracts`、`smoke-panel-contracts`、`smoke-panel-interactions`（U1–U10）。

## 核心功能与截图索引

以下界面由**真实构建的 `ImageGenPanel` / `VideoPanel` / `VoicePanel` / `MusicPanel`** 在无头 Chrome 中渲染，使用从已安装 DSH `app.asar` 提取的真实主题 token。数据来自 preview fixture（并非联网生成）；真实 MaaS 生成结果另见下文拼图。

| 编号 | 截图 | 证明点 |
| --- | --- | --- |
| 01 | [01-image-home-and-playbooks.png](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/01-image-home-and-playbooks.png) | 一级导航（生图 / 视频 / 音乐 / 语音 / 无限画布 / 素材库）与生图二级标签；四个生图模式全部完整可见 |
| 02 | [02-image-to-image.png](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/02-image-to-image.png) | 图生图模式与参考图上传入口 |
| 03 | [03-exact-design.png](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/03-exact-design.png) | 精确生图：设计需求、版式 JSON、Design 2 模型、可用生成按钮 |
| 04 | [04-image-layers.png](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/04-image-layers.png) | 图片分层：单参考图、2–10 层数量（当前 4）、Design Layer 2 模型 |
| 05 | [05-video-studio.png](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/05-video-studio.png) | 视频工作台：文生视频 / 图生视频 / 首尾帧 / 参考图 / 视频超分；H3 帧族模型；768P 与 2K |
| 06 | [06-video-upscale.png](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/06-video-upscale.png) | 视频超分：源视频入口、15MB 限制、RelayVSR 说明 |
| 07 | [07-voice-workspace-history.png](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/07-voice-workspace-history.png) | 语音工作台与统一历史栏（配音、设计试听、对白记录、画布 / 视频入口） |
| 08 | [08-music-workspace-history.png](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/08-music-workspace-history.png) | 音乐工作台：新增「快成曲」档位（ace-music-flash 隐藏路由），选中夏日晚风的 flash 结果（快成曲、42.8s）与统一历史栏 |
| 09 | [09-assets-library.png](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/09-assets-library.png) | 素材库分类已包含 Design 2、Qwen Image Pro、Design Layer 2 等新模型；preview 中内容为空态 |
| 10 | [10-video-upscale-with-history.png](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/10-video-upscale-with-history.png) | 视频超分支持“从视频历史选择”，且带可用历史片段时能展开选择器 |
| 12 | [12-history-image-drag-reference.png](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/12-history-image-drag-reference.png) | 图生图：从历史记录拖图片到「参考图片」时，区域出现虚线高亮与拖拽提示 |
| 13 | [13-upgrade-reminder.png](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/13-upgrade-reminder.png) | 工作台头部恢复升级提醒：有新版时显示 `发现新版 v1.35.0-suanli.4.3` |
| 14 | [14-upgrade-reminder-details.png](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/14-upgrade-reminder-details.png) | 点击提醒后的详情：当前/最新版本、随小助手更新说明、查看更新记录 |

补充功能：[历史图片拖入参考图片](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/history-image-reference-drag.md)。U11 验证了真实拖拽载荷、拖拽高亮、从历史地址拉取图片后变为常规参考图、按模型参考上限拦截超量拖放，以及「用作参考图」点击替代入口。

补充功能：**ace-music-flash 现在可用并已接入音乐写歌的「快成曲」档位**（`tier: 'flash'`）。真实 MaaS 调用成功并通过构建后的 runtime 持久化 42.83s / 48kHz 立体声 WAV；详见 [ace-music-flash 接入与实测](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/ace-music-flash-evaluation.md)，可播放样例见 [ace-music-flash-runtime-sample.mp3](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/audio/ace-music-flash-runtime-sample.mp3)。音乐 smoke 新增 `M3b`（WAV 时长解析）与 `M11b`（真实 submit 路由接受 flash 档）；面板交互新增 `M8`（界面选择快成曲档并提交 `tier=flash`，不显示 engine 名）。

补充功能：**升级提醒已恢复并列为硬性要求**。工作台打开 / 页面重新可见 / 每 30 分钟从当前 fork 的 dist `RELEASES.txt` 检查新版；发现更新时，头部显示可见提醒，点开有当前/最新版本、随小助手更新说明与更新记录链接。要求与实现见 [产品要求](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/requirements.md)；`verify-update-reminder` 守卫和 `smoke-update-reminder` 新增检查已进 `pnpm test`，UI 交互 U12 验证提醒、详情与更新后清除；完整套件 **946 PASS / 0 FAIL**。

整体的素材库与画布交互方案仍以可点击原型呈现：

- [多模态工作台原型 HTML](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/prototypes/multimodal-workbench.html)
- [生图与统一素材库原型](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/multimodal-workbench-image.png)
- [画布节点下一步与素材库原型](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/multimodal-workbench-canvas.png)
- [说明与未接入清单](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/multimodal-workbench-redesign.md)

## 真实 MaaS 产物（此前实调）

![真实 MaaS 图片与视频结果拼图](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/11-live-maas-results.jpg)

这张拼图汇总了此前已真实调用成功的产物，不是原型示意：

- Design 2 精确生图（布局 JSON）：2048×2048，33.9s；
- Qwen Image Pro 提示词增强：2688×1536，14.9s；
- Design Layer 2：46.3s 返回合成图 + 2 张 RGBA 图层（除拼图里的合成图 / 图层 1 外，实际共 3 张文件）；
- MiniMax H3 文生视频 2K：MaaS 实测输出 2688×1536，1.625s；
- MiniMax H3 首尾帧与参考生视频：真实 runtime 调用，实测输出分别为 1536×1536、2688×1536；
- RelayVSR：640×360 → 1280×720 HEVC，保留 2s 时长。

> 边界：本报告没有在这一轮重新发起付费生成；这里引用的是 2026-12-19 开发过程中真实返回的产物，保存于 `/tmp` 并已汇总缩略图。文生视频 2K 是 MaaS 原始接口实测；由构建后的 runtime 走通的记录是 768P 的首尾帧 / 参考生视频与 RelayVSR 超分。

## 本轮发现并修复的问题

1. **四个生图模式标签在配置栏里被裁切。** 实际截图里「图片分层」只露出「图片分」。原因是 `SegmentedControl` 的默认左右内边距让四个 tab 的总宽 320px 超出配置栏 272px。已在 `panel.module.css` 的 `.modeTabs [role='tab']` 收紧水平内边距；复测 `scrollWidth === clientWidth` 为 272px，最后一个 tab 的右边界为 268px，截图 01 正常显示全部四项。
2. **preview 预览 fixture 没有新模型。** 精确生图显示“当前模式暂无可用模型”、图片分层无可用模型。只更新了 `scripts/studio-preview.tsx` 的截图 fixture（加入 Design 2、Qwen Image Pro、Design Layer 2、H3 帧族 / 参考族，并让 H3 帧族作为视频默认）。真实网关模型目录本来已包含这些模型；此项只是让验收截图能反映真实可用状态，不涉及生产路由变更。

修复后重新执行：`pnpm run build`、`pnpm studio:preview`、`pnpm run typecheck`、`pnpm test`；全部通过（最终 `PNPM_TEST_EXIT=0`）。

## 尚未完成 / 不能算通过的项目

- **ace-music-flash**：已可用并已接入（先前 2026-12-19 记录到 `/v1/videos` 返回 400 Method Not Allowed；12-20 复测修复）。目前它仍是 `/v1/models` + 定价列表可见、但 `/v1/ov/capabilities` 和新 `/api/v1/models/catalog` 未列出的状态；本插件音乐路由不依赖能力目录，所以不影响使用。证据见 [ace-music-flash 接入与实测](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/ace-music-flash-evaluation.md)。
- **素材库右栏 / 共享素材选择器 / 上下文 chips / 画布“下一步”浮条**：仍是交互原型与设计，没有全部接入生产数据层；生产已落地的是导航分组、媒体历史互通与既有画布能力。
- 实际安装到 DSH 应用并接真实宿主做逐屏人工点测：本轮使用 preview harness 与现有自动化，不包含“安装后真机”验证；工作区也仍未提交、未安装。
- 自动化通过不能替代外部服务的付费端到端验证；真实 MaaS 的已成功记录见上方拼图与各功能文档。

## 复现命令

```bash
pnpm test
pnpm run typecheck
pnpm studio:preview
```

界面截图与本次测试结果汇总保存在本目录的 `images/acceptance/`；相关功能文档：

- [生图精确模式与分层](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/image-studio-precision-layers.md)
- [视频工作台与超分](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/video-studio-upscale.md)
- [语音工作台改版](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/voice-workspace-redesign-plan.md)
- [多模态工作台重整](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/multimodal-workbench-redesign.md)
