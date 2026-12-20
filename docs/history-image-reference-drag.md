# 历史图片拖入参考图片

在「普通生图 → 图生图 / 图片分层」的参考图片区，现在可以把右侧历史记录里的图片行直接拖进来作为参考图。

## 怎么用

1. 选择「生图」→「普通生图」→「图生图」（或「图片分层」）。
2. 在历史记录里按住一张图片行，拖到左侧「参考图片」区域。
3. 区域出现虚线高亮和「也可以把历史记录里的图片拖到这里作为参考图」提示；松手后，这张图进入参考图列表，和本地上传完全走同一条读取、缩略图、顺序与提交链路。

图片行上还有「用作参考图」按钮作为点击 / 键盘 / 触屏替代入口（仅在图生图 / 图片分层下出现）。拖拽行时使用历史记录行实际显示的缩略图，也就是该记录的第一张图片。

## 规则

- **只在对的位置生效**：只有图生图 / 图片分层模式（且工作区是普通生图）显示参考槽时，历史图片才可拖；其他模式不会出现假拖拽源。
- **复用现有上传校验**：通过历史图片 URL 拉取成 `File` 后交给 `useEditReferences.add`，因此仍校验 PNG / JPG / WEBP / GIF、单张 ≤10MB、合计 ≤16MB，并保留读取中、失败提示与可移除的缩略图。
- **遵守模型参考上限**：拖入 / 点击前先按当前模型的 `editReferenceCapacity` 检查；例如「图片分层」只有 1 张容量，已满时不会添加，并在错误区展开后显示「最多添加 1 张参考图，多余图片未添加。」
- **只接受本应用历史图片地址**：拖拽载荷的 URL 必须以 `/api/dsh-imagegen/history/image/` 开头；不是任何文本 / 外部地址都能变成参考图。
- 读取失败时提示「历史图片读取失败，请重试或重新生成。」，不会污染当前参考列表。

## 实现位置

- `src/client/reference-images.ts`：`HISTORY_IMAGE_DRAG_MIME`、`HistoryImageDragPayload`、`hasHistoryImageDrag`（拖拽悬停时用 MIME 类型判断，Chrome 在 dragover 阶段不暴露数据）与 `historyImageDragPayload`（解析并约束 URL）。
- `src/client/ReferenceImages.tsx`：承接 dragenter / dragover / dragleave / drop；高亮状态用 `data-drag-over`；保留原有本机文件拖拽与粘贴逻辑，不停止冒泡（宿主的全局拖放覆盖层仍能收尾）。
- `src/client/ImageGenPanel.tsx`：历史图片行产生拖拽载荷；`addHistoryImageReference` 完成 fetch → `File` → `refs.add`；并在参考模式下给图片行加「用作参考图」按钮。
- `src/client/reference-images.module.css`：拖拽高亮样式。
- `src/client/locales.ts`：中文 / English / Русский 四组文案。

## 测试与截图

`scripts/smoke-panel-interactions.mjs` 新增 **U11**：

- 历史记录图片行有 `draggable` 和专用拖拽数据；
- 拖进参考区时出现高亮，并显示拖拽提示；
- 松手后参考图数量 +1，生成了真实的 `data:image/png;base64,...` 数据 URL，并且发起的是历史图片路径请求；
- 切到「图片分层」后，超过 1 张参考图容量的拖放被拒绝并显示对应提示，不会多出参考图；
- 点「用作参考图」按钮也能添加同一张历史图片。

截图：[12-history-image-drag-reference.png](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/12-history-image-drag-reference.png)（真实构建界面；正在拖到参考区的高亮状态）。

![历史图片拖到参考图片区时的界面](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/12-history-image-drag-reference.png)

> 边界：当前只支持历史图片行；历史视频、歌曲、语音行沿用各自已有的拖拽/选择入口。重新拖入同一张图片不做去重（和重复选择本机文件一致）。截图数据来自 preview fixture，功能断言在 jsdom UI 测试中完成。
