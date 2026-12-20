# ace-music-flash 接入评估与实测

最后更新：2026-12-20 08:40（Asia/Singapore）

## 结论

**MaaS 现在已支持 ace-music-flash，已接入音乐工作台。** 2026-12-20 复测时 `POST /v1/videos` 不再返回昨天的 `Method Not Allowed`；按正确字段提交后可以完成真实任务并下载到 48kHz 立体声 WAV。构建后的 runtime 也已通过真实 MaaS 调用生成并持久化一首音频。

## 正确协议（当前 MaaS）

```json
POST /v1/videos
{
  "model": "ace-music-flash",
  "prompt": "[Verse]\n歌词……",
  "metadata": {
    "task_type": "t2m",
    "instructions": "温暖轻快的独立民谣，木吉他，夏日晚风，中文女声，温柔而松弛",
    "is_instrumental": false,
    "audio_duration": 60,
    "seed": 42
  }
}
```

- `prompt`：歌词（必填，不能为空）；纯器乐需要传 `[Instrumental]`，因为网关先校验 `prompt is required`。
- `metadata.task_type`：`t2m`。
- `metadata.instructions`：**必填的风格 caption**。缺少时任务会失败：`ACE-Music-V1-Flash requires 'instructions' carrying the song style caption`。
- `metadata.is_instrumental`：器乐时传 `true`；`metadata.audio_duration` 是**目标时长**，不是硬保证；`metadata.seed` 已被网关接受。
- 轮询仍是 `GET /v1/videos/{task_id}`；完成后 `metadata.url` 是 WAV 下载地址，响应里没有 duration。`music-engine` 现在从 WAV 头计算实际时长供历史和界面使用。

### 2026-12-20 真实调用结果

| 调用 | 输入 | 产出 | 耗时 |
| --- | --- | --- | --- |
| 原始接口：带歌词的 vocal song | `prompt`=歌词、`instructions`=民谣风格、无时长 | 48kHz / 立体声 PCM16 WAV，**36.71s** | 24s |
| 原始接口：器乐 | `prompt`=`[Instrumental]`、`is_instrumental:true`、`audio_duration:45` | 48kHz / 立体声 WAV，**169.19s** | 55s |
| 原始接口：指定目标 30s | 歌词 + `instructions` + `audio_duration:30` | 48kHz / 立体声 WAV，**51.11s** | 21s |
| **构建后的 runtime**：`runMusic({ play:'song', tier:'flash', … })` | 歌词 + 风格 caption | WAV，**42.83s**；8,223,404 bytes；model=`ace-music-flash`，tier=`flash`，priceCny=0.3 | 成功持久化 |

> 时长：`audio_duration` 只能作为目标传入，实测 30s 目标实际得到 51.11s，并不应宣传为精确时长。界面上「快成曲」因此和「成曲」一样禁用精确时长 / BPM / 调性 / 演唱语言控制，把目标时长当参考。

可播放样例：[ace-music-flash-runtime-sample.mp3](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/audio/ace-music-flash-runtime-sample.mp3)（由上述 runtime 生成的 WAV 转成的 192k MP3，仍是 42.83s）。

## 接入方式

当前产品仍然**不暴露模型选择器或内部模型名**，按用户选择的档位路由：

1. `MusicTier` 增加 `'flash'`。
2. 「写歌」的档位多了第 3 张卡片 **「快成曲」**（`data-tier="flash"`，占满一行），提示「快速生成完整成曲，48kHz WAV 输出」。原有「标准」「成曲」不变。
3. `routeMusic`：`play === 'song' && tier === 'flash'` → `ace-music-flash`，`priceCny: 0.3`；`executionMusicDecision` 会保留已提交的 flash 路由，重试不会静默换引擎。
4. `musicTaskBody`：flash 的 `prompt` 放歌词（空歌词或器乐用 `[Instrumental]`），`metadata.instructions` 放风格 caption，`audio_duration` 放目标时长，`seed` 原样传。
5. `validateMusicIntent`：快成曲拒绝精确时长、BPM、调性、演唱语言；支持纯器乐；风格描述上限 2000 字符、歌词上限 5000 字符；目标时长最低 30 秒。
6. 备用方案（用户明确点击才触发）：flash 失败后回退到标准 `music2`，并去掉它不能遵守的时长等参数。
7. 统一历史行优先显示音频自身探测出的实际时长，而不是请求里的目标时长。
8. `scripts/smoke-music.mjs` 覆盖路由、请求体、真实网关响应的 WAV 时长解析、真实 submit 路由的 `tier=flash`；`smoke-panel-interactions` 的 M8 验证界面可选、提交 `tier=flash`、且不暴露 engine 名。

## 仍然没有变的部分

- `/v1/ov/capabilities` 与 `/api/v1/models/catalog` 的 `audio` 列表里仍然没有 `ace-music-flash`；但 `/v1/models` 与 `/api/pricing` 有，价格 ¥0.3，且 `/v1/videos` 已可用。当前音乐路由本来就不经过能力目录，所以不影响使用。
- 不从模型列表自动生成音乐 picker；仍然按档位/意图走隐藏路由。
- 暂不把它用于 `cover` / `score` / `video-bgm`（能力标签只有「文生音乐」）；这些玩法沿用原引擎。

## 历史记录

同日上午（MaaS 尚未接通时）曾得到 `POST /v1/videos` → 400 `fail_to_fetch_task` / `Engine rejected task: Method Not Allowed`，且 `/v1/ov/capabilities` 与 `/api/v1/models/catalog` 无条目；当时没有接入。2026-12-20 复测已恢复，上述结论与实现取代旧记录。
