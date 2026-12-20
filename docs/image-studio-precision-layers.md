# 生图工作台：精确生图、图生图与图片分层

## 结论

在原有「文生图 / 图生图 / 视频」工作台上增加两个独立模式：

- **精确生图（design2）**：先由宿主对话模型把设计需求扩成可编辑的 Figma 式版式 JSON，再以 JSON 本身作为 Design 2 的提示词。版式包含 `canvas_settings`、从后到前的 `layers`、归一化坐标、前后关系、逐字文案与 HEX 色值。
- **图片分层（design-layer-2）**：单张参考图 + 2–10 的层数 + 尺寸，走 `/images/edits` 的 `layers` 字段。返回 1 张叠合图 + N 张 RGBA 层，界面标明「合成图 / 图层 N」。

原有「文生图 / 图生图」继续保留，并补进 `design2`、`qwen-image-pro`、`design-layer-2` 三个模型选项（`minimax-h3-image` 原本已有）。参考图上限按模型分开：H3 4 张、Qwen 3 张、Design 2 与分层各 1 张。

## 模型与协议

| 模型 | 用途 | 实测/官方约束 |
|---|---|---|
| `design2` | 文生图 / 单图参考编辑 / 精确生图 | `/images/generations` 与 multipart `/images/edits` 均可用；使用 2K 尺寸；输出 RGBA |
| `qwen-image-pro` | 文生图 / 多图编辑 | `/images/generations` 与 multipart `/images/edits` 均可用；使用 Qwen 官方推荐 2K 比例尺寸 |
| `design-layer-2` | 仅图片分层 | `/images/edits` 必须有 `image`；multipart 接受 `layers`；尺寸可指定；输出 N+1 张图 |
| `minimax-h3-image` | 文生图 / 图生图 | 沿用既有 h3-image 族 2K 尺寸与参考图规则 |

### 为什么额外添加三个模型选项

MaaS 的 `/v1/ov/capabilities` 快照没有列出 `design2`、`qwen-image-pro`、`design-layer-2`，但 `/v1/models` 与真实调用都确认它们存在。插件只在网关域名是 `maas.ovaijisuan.com` 时把这三项合并进选择器与宿主的渠道映射，其他网关不会凭空多出模型。目录中的展示别名、网关请求和筛选都走同一份 `EXTRA_IMAGE_MODELS`。

### 请求参数

- `design2` 与 H3 共用 2K 比例表；不再发送 `quality` / `detail`。
- `qwen-image-pro` 的 16:9 走 `2688x1536`，4:3 走 `2368x1728`，其余见 `src/engine.ts` 的 `QWEN_IMAGE_SIZE_BY_RATIO`；文生图 JSON 与图生图 multipart 都发送 `prompt_extend`，默认 `true`，可用请求级 `promptExtend:false` 关闭。
- `design-layer-2` 只允许 `mode: 'edit'`、要求 `layers` 为 2–10 的整数，并且一次请求只生成一组（不会按数量 `n` 重复调用），否则在发请求前就拒绝。
- 分层编辑**不使用** new-api 的 `X-New-Api-Async` 头：真实 MaaS 验收发现异步 job 只回合成图，会丢掉付费的 RGBA 层；改成同步 edits 后同一次请求返回 `[合成图, 图层 1, 图层 2]`。
- 分层的 16:9 用 `2048x1152`，1:1 用 `1024x1024`；其他比例见 `LAYER_SIZE_BY_RATIO`。

## 提示词增强

- **精确生图**：`POST /api/dsh-imagegen/prompt-enhance`，`mode: 'design'`。宿主对话模型按 Figma 式图层规范返回 JSON；服务端验证 `canvas_settings` 和至少一个图层并把画幅钉为当前选择的比例，再把 JSON 回填到可编辑文本框。生成前再次验证 JSON；不合格不会发给生图模型。
- **Qwen**：每请求显式发送 `prompt_extend`，使用官方内置改写；当调用方已自行润色时可关闭。
- **原有文生图 / 图生图**：保留原有提示词增强按钮。
- **图片分层**：提示词只描述整张图的整体内容，不由提示词控制单层语义（官方模型卡说明）；界面因此把输入标为「可选」，并把层数与画幅放到独立请求参数，不把「拆成背景/人物/文字层」当写作规则。

## 验证

- `scripts/smoke-maas-wire.mjs`：新增 design2 / qwen 的文生图与图生图请求体，layers 字段、尺寸、数量及发请求前校验的测试。
- `scripts/smoke-image-studio.mjs`：额外模型合并的域名边界、design JSON 增强的解析与拒绝、分层结果的「合成图 / 图层 N」标签和 `workflow/layers` 历史元数据。
- `scripts/smoke.mjs` C0b：设计模式增强路由。
- `scripts/smoke-panel-interactions.mjs` U7/U8：精确生图从设计需求 → 版式 JSON → Design 2 提交的界面流程，以及图片分层上传参考图、设置层数、提交并显示标注图层的流程。
- 真实 MaaS 探针（2026-12-19，临时测试目录，未写入用户历史）：
  - `design2` 文生图与图生图均成功；传入方形 JSON 版式后，输出正确包含标题「精确生图」、米白底和标题下方红色方块。
  - `qwen-image-pro` 文生图（显式 `prompt_extend:true`）与图生图均成功。
  - `design-layer-2` 对一张幻灯片参考图传 `layers=2` 成功返回 3 张图（合成图 + 2 层），其中图层含透明 alpha。
  - 以上三个模型本次输出均为 RGBA PNG；未对透明底承诺做单独开关。

## 参考

- [Ming-Image 官方仓库（Figma 式 JSON 提示词与提示词增强规范）](https://github.com/inclusionAI/Ming-Image)
- [Qwen-Image 文生图 API](https://help.aliyun.com/zh/model-studio/qwen-image-api)
- [Qwen-Image 图像编辑 API](https://help.aliyun.com/zh/model-studio/qwen-image-edit-api)
- [Qwen-Image-Layered](https://github.com/QwenLM/Qwen-Image-Layered)
- [MiniMax 图片生成指南](https://platform.minimax.io/docs/guides/image-generation)

说明：Design 2 是 MaaS 的模型别名；精确生图使用 Figma 式 JSON 这一写法来自官方 Design 模型卡的公开实践，并已在当前 MaaS 的 `design2` 上实图验证，不代表一定等同于某一个开源权重版本。
