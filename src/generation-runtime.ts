/**
 * Shared host-side generation runtime. Both the browser routes and Agent tools
 * submit to this one queue so persisted history and cancellation semantics stay
 * identical regardless of where a request originated.
 *
 * Requests carry a channel id (host-filled by the route/tool resolution); the
 * runtime picks that channel's upstream credentials, otherwise the default
 * channel, and records a channel snapshot on the history entry so usage
 * counters and filters survive channel deletion.
 */

import { randomUUID } from 'node:crypto'
import { generateImage, ImageGenError, type UpstreamConfig } from './engine.ts'
import { generateVideo, VideoGenError } from './video-engine.ts'
import { generateMusic, MusicGenError } from './music-engine.ts'
import { listSpeechGatewayCapabilities, listSpeechGatewayModels, SpeechGenError, synthesizeSpeech } from './speech-engine.ts'
import { executionMusicDecision, validateMusicIntent } from './music-model-catalog.ts'
import { estimateSpeechPrice, speechAvailability, speechModelInfos, validateSpeechRequestShape, SPEECH_MODEL_FAMILY } from './speech-model-catalog.ts'
import { chunkSpeechText, shapeSpeechChunk } from './speech-text.ts'
import { applyPlan, adoptPlan, planVideo, requirePrompt, VideoPlanError, type ChatCompleter } from './video-director.ts'
import { describeVideoModel } from './video-model-catalog.ts'
import { appendVideoHistory } from './video-store.ts'
import { appendMusicHistory, readPendingMusicTasks, removePendingMusicTask, writePendingMusicTask } from './music-store.ts'
import { appendSpeechHistory, readPendingSpeechTasks, readProjectAutoVoice, removePendingSpeechTask, saveProjectAutoVoice, voiceReferenceDataUri, writePendingSpeechTask } from './voice-store.ts'
import { concatSpeechFiles, probeAudioDuration, processSpeechFile, speechCollapsed, voiceTempDir } from './voice-media.ts'
import { findTool } from './video-tools.ts'
import { appendHistory } from './history-store.ts'
import { GenerationTaskQueue } from './task-queue.ts'
import { VideoTaskQueue, type VideoTask } from './video-task-queue.ts'
import { MusicTaskQueue } from './music-task-queue.ts'
import { SpeechTaskQueue } from './speech-task-queue.ts'
import { recordDiagnostic } from './diagnostics-store.ts'
import { runCodeRender, type CodeChatCompleter } from './code-render-runtime.ts'
import { CodeRenderError } from './code-render.ts'
import { stripReasoning, type ChatOptions, type ChatTarget, type HostChatClient } from './prompt-enhancer.ts'
import type { ChannelConfig, GeneratedImage, GenerateRequest, GenerateResult, HistoryEntry, HistoryEntryInput, VideoDirectorPlan, VideoGenerateRequest, VideoGenerateResult, VideoHistoryEntry, VideoResolution, MusicGenerateRequest, MusicGenerateResult, MusicLyricsRequest, SpeechGenerateRequest, SpeechGenerateResult, SpeechModelInfo } from './protocol.ts'

/** A channel with its resolved API key (the settings doc holds the key
 *  separately so redacted reads never expose it). */
export interface RuntimeChannel extends ChannelConfig {
  /** 上一次解析到的密钥。网关渠道的密钥随时可能变，提交前以 `resolveApiKey` 为准。 */
  apiKey: string
  /**
   * 提交前重新解析密钥。
   *
   * 网关渠道的凭据属于账号而不是配置：凭据服务约定使用方不跨操作缓存，所以每次提交
   * 都要重新解析。缺省时用 `apiKey` 字段（自带密钥的渠道）。
   * @returns 本次提交要用的密钥。
   */
  resolveApiKey?: () => Promise<string>
}

/** The resolved channels view the runtime picks upstream credentials from. */
export interface ChannelsView {
  channels: RuntimeChannel[]
  defaultChannelId: string
}

/**
 * 本次提交要用的密钥。
 * @param channel - 解析到的渠道。
 * @returns 重新解析到的密钥（退出登录后为空串，不回落到旧密钥），或渠道自带的固定密钥。
 */
async function apiKeyOf(channel: RuntimeChannel): Promise<string> {
  if (channel.resolveApiKey === undefined) return channel.apiKey
  return await channel.resolveApiKey()
}

export interface HistorySink {
  append(entry: HistoryEntryInput): Promise<HistoryEntry[]>
}

/**
 * The DSH host's own conversation model — the one the user already talks to in
 * the chat panel, NOT a plugin setting.
 *
 * Injected by the host entry (which is the only place that owns the `agents` /
 * `agentDefaultModel` services) so the runtime never composes an agent itself.
 * Every chat-shaped call in this plugin (code render, video planning, prompt
 * editing, canvas light skills) goes through it; a host that mounts no
 * conversation model has no chat capability at all.
 */
export type HostChatSeam = HostChatClient

/**
 * Seam for the director planning step: the chat target a plan is recorded
 * against, and the call itself.
 *
 * Injected rather than imported so a test can supply a scripted completer
 * without composing an agent.
 */
export interface VideoDirectorSeam {
  /** The model label the plan is recorded with. */
  resolveConfig: () => ChatTarget
  /** Complete one chat turn. */
  complete: ChatCompleter
}

export class ImageGenerationRuntime {
  readonly queue: GenerationTaskQueue
  /** Video runs through its own queue: a render takes minutes, not seconds. */
  readonly videoQueue: VideoTaskQueue
  /** Music runs through its own queue: submits are async upstream and survive page closure. */
  readonly musicQueue: MusicTaskQueue
  /** Offline speech synthesis: concurrency 2, with possibly-charged unknown outcomes. */
  readonly speechQueue: SpeechTaskQueue
  private speechModelsCache: { at: number; key: string; models: SpeechModelInfo[] } | undefined

  constructor(
    private readonly resolve: () => ChannelsView,
    private readonly history: HistorySink = { append: appendHistory },
    private readonly director?: VideoDirectorSeam,
    /** The DSH host's own conversation model; the only chat model this plugin has. */
    private readonly hostChat?: HostChatSeam,
  ) {
    // Every task runs in parallel up to this small host-wide limit; a
    // four-model comparison fits within it in a single wave.
    this.queue = new GenerationTaskQueue((request, signal) => this.run(request, signal), 4)
    // Video concurrency is 1: renders are minutes long and providers queue
    // them anyway, so parallel submits only make the queue less predictable.
    this.videoQueue = new VideoTaskQueue((request, signal) => this.runVideo(request, signal), 1)
    this.musicQueue = new MusicTaskQueue((request, signal) => this.runMusic(request, signal), 1, {
      readPending: readPendingMusicTasks,
      writePending: writePendingMusicTask,
      removePending: removePendingMusicTask,
      recordFailure: input => {
        recordDiagnostic({
          phase: 'music-submit',
          channel: 'music-queue',
          model: input.model,
          mode: input.mode,
          url: 'local/music-queue',
          method: 'LOCAL',
          failureCode: input.code,
          message: input.message,
          hadAuth: false,
        })
      },
    })
    this.speechQueue = new SpeechTaskQueue((request, signal) => this.runSpeech(request, signal), 2, {
      readPending: readPendingSpeechTasks,
      writePending: writePendingSpeechTask,
      removePending: removePendingSpeechTask,
      recordFailure: input => {
        recordDiagnostic({
          phase: 'speech-submit',
          channel: 'speech-queue',
          model: '',
          mode: 'speech',
          url: 'local/speech-queue',
          method: 'LOCAL',
          failureCode: input.code,
          message: input.message,
          hadAuth: false,
        })
      },
    })
  }

  /**
   * Resolve the channel that owns one video model alias.
   *
   * 顺序：显式 `channelId`（渠道存在就以它为准，**包括它没配这条别名的情况**）
   * → 别名所在的第一个渠道 → 默认渠道 → 第一个渠道。
   *
   * 为什么显式渠道跑在别名命中前面：同一个别名可以在多个渠道各配一份，各自映射
   * 到不同的上游 id、用不同的 key 计费。「别名配在谁那儿」是猜出来的（取第一个
   * 命中的渠道），`channelId` 是用户选出来的；把猜测放在选择前面，用户明明选了
   * B，请求仍会被恰好也配了同名别名的 A 抢走，事后只能翻 history 的渠道快照才
   * 看得出走了哪个 key。
   *
   * 为什么第二档是硬用而不是退回别名所在渠道：显式选了却悄悄换渠道，等于拿用户
   * 另一把 key 去计费，还把失败点藏起来。硬用会让上游 id 退化成别名本身，随即在
   * `describeVideoModel` 处报 `video-unknown-model`——错误出现在用户能理解的位置
   * （「这个渠道没配这个模型」），而不是一条由别的渠道付钱的成功记录。
   */
  private videoChannel(model: string, channelId: string | undefined, view: ChannelsView): RuntimeChannel | undefined {
    // 前两档合成一次查找：只要这个渠道还在，它有没有这条别名都以它为准。
    const explicit = channelId === undefined
      ? undefined
      : view.channels.find(candidate => candidate.id === channelId)
    const byAlias = view.channels.find(candidate =>
      (candidate.videoModels ?? []).some(row => row.alias === model))
    return explicit
      ?? byAlias
      ?? view.channels.find(candidate => candidate.id === view.defaultChannelId)
      ?? view.channels[0]
  }

  /**
   * Resolve the chat target used by the director step.
   *
   * Absent on hosts that mount no conversation model: planning then runs on the
   * offline backend rather than failing, so video still works.
   */
  private directorSeam(): VideoDirectorSeam | undefined {
    return this.director
  }

  /**
   * Run the planning step for one video request.
   *
   * Deliberately public and side-effect free (it never renders, never writes
   * history) so the preview route can show the same plan the submit path will
   * use, without spending a render.
   */
  async planVideoRequest(request: VideoGenerateRequest, signal?: AbortSignal): Promise<VideoDirectorPlan> {
    const view = this.resolve()
    const channel = this.videoChannel(request.model, request.channelId, view)
    const upstream = channel === undefined
      ? request.model
      : (channel.videoModels ?? []).find(row => row.alias === request.model)?.id ?? request.model
    const seam = this.directorSeam()
    return planVideo(
      {
        mode: request.mode,
        prompt: request.prompt,
        aspectRatio: request.aspectRatio,
        resolution: request.resolution,
        seconds: request.seconds,
        model: upstream,
        hasReference: request.image !== undefined
          || request.firstFrame !== undefined
          || request.lastFrame !== undefined
          || (request.images?.length ?? 0) > 0,
      },
      seam?.resolveConfig(),
      seam?.complete,
      signal,
    )
  }

  /** Resolve the gateway channel for music. Music routing chooses a model, not a channel. */
  private musicChannel(channelId: string | undefined, view: ChannelsView): RuntimeChannel | undefined {
    return view.channels.find(candidate => candidate.id === channelId)
      ?? view.channels.find(candidate => candidate.id === view.defaultChannelId)
      ?? view.channels[0]
  }


  /** Resolve the gateway channel for speech. Like music, speech chooses a model, not a channel. */
  private speechChannel(channelId: string | undefined, view: ChannelsView): RuntimeChannel | undefined {
    return view.channels.find(candidate => candidate.id === channelId)
      ?? view.channels.find(candidate => candidate.id === view.defaultChannelId)
      ?? view.channels[0]
  }

  private async speechUpstream(channelId: string | undefined): Promise<{ apiUrl: string; apiKey: string; channelName?: string }> {
    const view = this.resolve()
    const channel = this.speechChannel(channelId, view)
    if (channel === undefined) throw new SpeechGenError('当前账号没有可用的语音渠道：请确认已登录，且账号有语音模型权限', 'no-channels')
    return { apiUrl: channel.apiUrl, apiKey: await apiKeyOf(channel), channelName: channel.name }
  }

  /** `/v1/models` backed availability, cached for about five minutes per credential/channel. */
  async speechModels(channelId?: string, refresh = false): Promise<SpeechModelInfo[]> {
    const upstream = await this.speechUpstream(channelId)
    const key = `${upstream.apiUrl}\n${upstream.channelName ?? ''}\n${upstream.apiKey.length}`
    if (!refresh && this.speechModelsCache !== undefined && this.speechModelsCache.key === key && Date.now() - this.speechModelsCache.at < 5 * 60_000) {
      return this.speechModelsCache.models
    }
    // `/v1/models` is the authoritative source on the production gateway. The
    // capability catalog is queried in parallel because the availability contract
    // is a union: a future generate_speech row must count even when /v1/models
    // does not republish it. A catalog failure must not hide working speech ids.
    const [ids, catalogEntries] = await Promise.all([
      listSpeechGatewayModels(upstream),
      listSpeechGatewayCapabilities(upstream).catch(() => []),
    ])
    const availability = speechAvailability(catalogEntries, ids)
    const models = speechModelInfos(availability)
    this.speechModelsCache = { at: Date.now(), key, models }
    return models
  }

  /**
   * Generate one offline speech task. Every chunk×candidate pair is one paid
   * gateway request; files are concatenated and loudness-normalised locally.
   */
  async runSpeech(request: SpeechGenerateRequest, signal?: AbortSignal): Promise<SpeechGenerateResult> {
    const invalid = validateSpeechRequestShape(request)
    if (invalid !== undefined) throw new SpeechGenError(invalid, 'invalid-request')
    if (findTool('ffmpeg') === undefined || findTool('ffprobe') === undefined) {
      throw new SpeechGenError('语音合成后的拼接、响度检查与后期需要本机 ffmpeg / ffprobe', 'voice-tools-missing')
    }
    const upstream = await this.speechUpstream(request.channelId)
    const family = SPEECH_MODEL_FAMILY[request.model]
    const chunks = chunkSpeechText(request.text, family)
    if (chunks.length === 0) throw new SpeechGenError('请先输入要配音的文本', 'invalid-request')
    const candidates = Math.max(1, Math.min(4, Math.round(request.candidates ?? 3)))
    const priceCny = estimateSpeechPrice(request.model, chunks.length, candidates)
    const baseSeed = request.seed ?? Math.floor(Math.random() * 1_000_000_000)
    let refAudio: string | undefined
    let refText: string | undefined
    if (request.voiceId !== undefined && request.voiceId !== '') {
      const reference = await voiceReferenceDataUri(request.voiceId)
      if (reference === undefined) throw new SpeechGenError('选择的音色已不在音色库中', 'voice-not-found')
      refAudio = reference.dataUri
      refText = reference.voice.refText
    }
    // An uncast drama role is consistent across the project: once its first
    // line locked a voice, later lines clone that locked reference instead of
    // rolling a new random voice per line.
    let roleLockMissing = false
    if (refAudio === undefined && family === 'drama' && request.purpose === 'drama-line'
        && request.projectId !== undefined && request.role !== undefined) {
      const locked = await readProjectAutoVoice(request.projectId, request.role)
      if (locked !== undefined) {
        refAudio = locked.dataUri
        refText = locked.autoVoice.refText
      } else {
        roleLockMissing = true
      }
    }
    const warnings = [...new Set(chunks.flatMap(chunk => shapeSpeechChunk(chunk.text, family, request.instructions).warnings))]
    const takes: Array<{ bytes: Buffer; mime: string; duration?: number; candidate: number; seed?: number; chunks: number; attempts?: number; meanVolumeDb?: number; suspectedCollapse?: boolean }> = []
    // tts3 without a reference picks a random voice per request. The chain
    // contract: chunk 1 of each candidate becomes the reference for the rest
    // of that candidate, so one take never changes speaker between chunks.
    const chainWanted = refAudio === undefined && family === 'drama'
    const chainFailures: string[] = []
    let firstChunkCapture: { bytes: Buffer; text: string; duration: number } | undefined
    const dir = await voiceTempDir()
    try {
      for (let candidate = 1; candidate <= candidates; candidate += 1) {
        const chunkFiles: string[] = []
        const paragraphAfter: boolean[] = []
        let attempts = 0
        let meanVolumeDb: number | undefined
        let durationTotal = 0
        let suspectedCollapse = false
        let chainRef: { dataUri: string; text: string } | undefined
        const candidateSeed = baseSeed + candidate - 1
        try {
        for (const [index, chunk] of chunks.entries()) {
          if (signal?.aborted === true) throw new SpeechGenError('已取消', 'cancelled')
          const shaped = shapeSpeechChunk(chunk.text, family, request.instructions)
          const chunkRefAudio = chainWanted && index > 0 ? chainRef?.dataUri : refAudio
          const chunkRefText = chainWanted && index > 0 ? chainRef?.text : refText
          const output = await synthesizeSpeech(upstream, {
            model: request.model,
            text: chunk.text,
            ...request.instructions === undefined ? {} : { instructions: request.instructions },
            seed: candidateSeed + index * 101,
            collapseGuard: request.collapseGuard,
          }, {
            ...chunkRefAudio === undefined ? {} : { refAudio: chunkRefAudio },
            ...chunkRefText === undefined ? {} : { refText: chunkRefText },
            ...signal === undefined ? {} : { signal },
          })
          attempts += output.attempts
          meanVolumeDb = meanVolumeDb === undefined ? output.meanVolumeDb : Math.min(meanVolumeDb, output.meanVolumeDb ?? meanVolumeDb)
          durationTotal += output.duration ?? 0
          if (output.suspectedCollapse === true) suspectedCollapse = true
          if (chainWanted && index === 0) {
            const usable = output.duration !== undefined && output.duration <= 15
              && !speechCollapsed({ meanVolumeDb: output.meanVolumeDb }, output.duration, chunk.text)
            if (!usable && chunks.length > 1) {
              throw new SpeechGenError('tts3 不选音色时，首段音频必须短于 15 秒且清晰，才能锁定后续分段的音色；本次首段不满足。请从音色库选择一个音色后重试', 'voice-chain-unusable')
            }
            if (usable) {
              chainRef = { dataUri: `data:audio/wav;base64,${output.bytes.toString('base64')}`, text: shaped.input }
              if (candidate === 1 && output.duration !== undefined) {
                firstChunkCapture = { bytes: output.bytes, text: shaped.input, duration: output.duration }
              }
            }
          }
          const file = `${dir}/c${candidate}-chunk${index}.wav`
          await import('node:fs/promises').then(fs => fs.writeFile(file, output.bytes))
          chunkFiles.push(file)
          paragraphAfter.push(chunk.paragraphAfter)
        }
        } catch (error) {
          // A candidate whose first chunk cannot anchor the chain fails on its
          // own: other candidates may still produce consistent takes, and the
          // failure reaches the user as an explicit warning instead of a bill
          // for the remaining chunks.
          if (error instanceof SpeechGenError && error.code === 'voice-chain-unusable') {
            chainFailures.push(`候选 ${candidate}：${error.message}`)
            continue
          }
          throw error
        }
        const joined = `${dir}/candidate-${candidate}-joined.wav`
        await concatSpeechFiles({
          files: chunkFiles,
          paragraphAfter,
          sentenceGapMs: request.sentenceGapMs ?? 250,
          paragraphGapMs: request.paragraphGapMs ?? 600,
          outputFile: joined,
        })
        const processed = `${dir}/candidate-${candidate}.wav`
        // Loudness normalisation is part of the audition contract: candidates
        // must be comparable without one take winning merely by being louder.
        await processSpeechFile(joined, processed, request.post, true)
        const bytes = await import('node:fs/promises').then(fs => fs.readFile(processed))
        const measuredDuration = await probeAudioDuration(processed)
        takes.push({
          bytes,
          mime: 'audio/wav',
          ...measuredDuration === undefined ? { duration: Number((durationTotal + Math.max(0, chunks.length - 1) * ((request.sentenceGapMs ?? 250) / 1000)).toFixed(3)) } : { duration: measuredDuration },
          candidate,
          seed: candidateSeed,
          chunks: chunks.length,
          attempts,
          ...meanVolumeDb === undefined ? {} : { meanVolumeDb },
          ...suspectedCollapse ? { suspectedCollapse: true } : {},
        })
      }
    } finally {
      await import('node:fs/promises').then(fs => fs.rm(dir, { recursive: true, force: true })).catch(() => {})
    }

    if (takes.length === 0) {
      throw new SpeechGenError(chainFailures[0] ?? '语音合成没有产出可用候选', 'voice-chain-unusable')
    }
    if (chainFailures.length > 0) warnings.push(...chainFailures)
    // The first generated line of an uncast role becomes that role's locked
    // reference for the rest of the project. Persisted only when the capture
    // is a legal clone reference; otherwise the next line tries again.
    if (roleLockMissing && chainWanted && firstChunkCapture !== undefined
        && request.projectId !== undefined && request.role !== undefined && request.lineId !== undefined) {
      await saveProjectAutoVoice(request.projectId, request.role, {
        lineId: request.lineId,
        lineNumber: request.lineNumber ?? 1,
        refText: firstChunkCapture.text,
        bytes: firstChunkCapture.bytes,
        duration: firstChunkCapture.duration,
      }).catch(() => undefined)
    }
    const effective: SpeechGenerateRequest = { ...request, seed: baseSeed, priceCny, channel: upstream.channelName }
    try {
      const history = await appendSpeechHistory(effective, takes, { warnings })
      return {
        audios: history[0]?.audios ?? [],
        history,
        model: request.model,
        priceCny,
        chunkCount: chunks.length,
        ...warnings.length === 0 ? {} : { warnings },
      }
    } catch (error) {
      return {
        audios: [],
        model: request.model,
        priceCny,
        chunkCount: chunks.length,
        ...warnings.length === 0 ? {} : { warnings },
        historyError: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * Generate one music task: route the user's intent to one engine, submit,
   * poll, download, then persist the audio. There is deliberately no automatic
   * fallback to another price tier: failure is retried explicitly by the user.
   */
  async runMusic(request: MusicGenerateRequest, signal?: AbortSignal): Promise<MusicGenerateResult> {
    const invalid = validateMusicIntent(request)
    if (invalid !== undefined) throw new MusicGenError(invalid, 'invalid-request')
    const view = this.resolve()
    const channel = this.musicChannel(request.channelId, view)
    if (channel === undefined) {
      throw new MusicGenError('当前账号没有可用的音乐渠道：请确认已登录，且账号有音乐模型权限', 'no-channels')
    }
    const decision = executionMusicDecision(request)
    const effective: MusicGenerateRequest = {
      ...request,
      channel: channel.name,
      upstream: decision.model,
      priceCny: decision.priceCny,
    }
    const key = await apiKeyOf(channel)
    const result = await generateMusic(
      { apiUrl: channel.apiUrl, apiKey: key, apiUrlFull: channel.apiUrlFull, channelName: channel.name },
      effective,
      signal ?? new AbortController().signal,
    )
    try {
      const history = await appendMusicHistory(effective, result.audios, {
        ...result.scoreAbc === undefined ? {} : { scoreAbc: result.scoreAbc },
        ...result.remoteTaskId === undefined ? {} : { upstreamTaskId: result.remoteTaskId },
      })
      const stored = history[0]
      return {
        audios: stored?.audios ?? [],
        history,
        ...result.scoreAbc === undefined ? {} : { scoreAbc: result.scoreAbc },
        model: decision.model,
        priceCny: decision.priceCny,
        ...result.durationSeconds === undefined ? {} : { durationSeconds: result.durationSeconds },
      }
    } catch (error) {
      return {
        audios: result.audios.map(audio => ({
          url: audio.sourceUrl,
          sourceUrl: audio.sourceUrl,
          mime: audio.mime,
          bytes: audio.bytes.byteLength,
          ...audio.duration === undefined ? {} : { duration: audio.duration },
        })),
        ...result.scoreAbc === undefined ? {} : { scoreAbc: result.scoreAbc },
        model: decision.model,
        priceCny: decision.priceCny,
        ...result.durationSeconds === undefined ? {} : { durationSeconds: result.durationSeconds },
        historyError: error instanceof Error ? error.message : String(error),
      } as MusicGenerateResult
    }
  }

  /** Use the host conversation model to draft structured lyrics without spending music quota. */
  async writeMusicLyrics(request: MusicLyricsRequest, signal?: AbortSignal): Promise<string> {
    const host = this.hostChat
    if (host === undefined || !host.available()) throw new MusicGenError('当前没有可用的对话模型：请先在对话面板里选择一个模型', 'no-chat-model')
    const answer = await host.complete({
      temperature: 0.75,
      maxTokens: 1800,
      system: '你是多语言歌词创作助手。根据用户主题写一首可直接用于 AI 音乐生成的分段歌词。必须严格使用用户指定或主题中明确要求的语言写作；使用 [Verse]、[Chorus]、[Bridge] 等段落标签；不要输出歌名、解释、Markdown 或额外说明。歌词应自然、有画面、避免陈词滥调，长度适中。',
      content: `主题：${request.topic}\n语言：${request.language?.trim() || '自动判断；主题明确要求某种语言时必须使用该语言，否则使用中文'}\n曲风：${request.style ?? '按主题自动判断'}`,
      ...signal === undefined ? {} : { signal },
    })
    // Reasoning blocks must never enter the lyrics editor. A fenced answer is
    // unwrapped rather than deleted: models often put the whole lyric sheet in
    // one fence, and deleting the fence used to throw away the only content.
    let cleaned = stripReasoning(answer).trim()
    cleaned = cleaned.replace(/^```(?:[a-z]+)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim()
    const firstSection = /\[(intro|verse|chorus|bridge|outro)[^\]]*\]/i.exec(cleaned)
    if (firstSection !== null && firstSection.index > 0) cleaned = cleaned.slice(firstSection.index).trim()
    if (cleaned === '') throw new MusicGenError('对话模型没有返回可用歌词', 'empty-lyrics')
    return cleaned
  }

  /** Generate one video: submit, poll, download, then persist the clip. */
  async runVideo(request: VideoGenerateRequest, signal?: AbortSignal): Promise<VideoGenerateResult> {
    // ---- code path --------------------------------------------------------
    // `renderer: 'code'` is a different production path, not a different model:
    // a chat model writes drawing code and this host renders it. It runs
    // BEFORE channel resolution on purpose — the whole point is that no video
    // provider (and no video model alias) is needed.
    if (request.renderer === 'code') return await this.runVideoCode(request, signal)

    const view = this.resolve()
    const channel = this.videoChannel(request.model, request.channelId, view)
    if (channel === undefined) {
      throw new VideoGenError('当前账号没有可用的视频模型：请确认已登录，且账号有视频模型权限', 'no-channels')
    }
    // Map the panel's alias onto the channel's upstream id, exactly like the
    // image path does, so the engine always sends the real gateway model id.
    const mapping = (channel.videoModels ?? []).find(row => row.alias === request.model)
    const upstream = mapping?.id ?? request.model
    const family = describeVideoModel(upstream).family
    if (family === 'unknown') {
      throw new VideoGenError(`渠道「${channel.name}」未为模型「${request.model}」配置视频协议族；请在渠道的视频模型中改用受支持的视频模型`, 'video-unknown-model')
    }

    // ---- director step ----------------------------------------------------
    // Runs BEFORE the engine and its output IS the request: the planned prompt
    // and parameters are what gets submitted. With planning off the request is
    // passed through untouched (the historical behaviour).
    let plan: VideoDirectorPlan | undefined
    let effective: VideoGenerateRequest = { ...request, upstream }
    if (request.plan === true && request.mode !== 'upscale') {
      // A plan the caller already previewed is REUSED rather than re-planned:
      // the chat model is not deterministic, so re-planning would submit a
      // different prompt from the one the user just approved. The previewed
      // plan is re-clamped against this request (it travels over the wire), so
      // a tampered plan still cannot widen a parameter.
      try {
        requirePrompt(request.prompt)
      } catch (error) {
        if (error instanceof VideoPlanError) throw error
        throw new VideoPlanError(error instanceof Error ? error.message : String(error))
      }
      const startedAt = Date.now()
      plan = request.planPreview !== undefined
        ? adoptPlan(request, upstream)
        : await this.planVideoRequest(request, signal)
      if (plan.degraded) {
        // A degraded plan still renders, but the reason has to survive: it is
        // the difference between "the chat model is down" and "the chat model
        // answered nonsense", and nothing else records it.
        recordDiagnostic({
          phase: 'video-plan',
          channel: channel.name,
          model: request.model,
          mode: request.mode,
          url: 'chat/completions',
          method: 'POST',
          failureCode: 'video-plan-degraded',
          message: plan.degradedReason ?? '规划降级为离线模式',
          requestExcerpt: plan.notes.length > 0 ? plan.notes.join(' · ') : undefined,
          durationMs: Date.now() - startedAt,
          // The host conversation model is already authenticated by the host;
          // the flag only says whether a model was reachable at all.
          hadAuth: (this.directorSeam()?.resolveConfig().model.trim() ?? '') !== '',
        })
      }
      effective = applyPlan(effective, plan)
    }

    const videoKey = await apiKeyOf(channel)
    const result = await generateVideo(
      { apiUrl: channel.apiUrl, apiKey: videoKey, apiUrlFull: channel.apiUrlFull, protocol: channel.protocol, channelName: channel.name } satisfies UpstreamConfig,
      effective,
      { ...signal === undefined ? {} : { signal }, family },
    )
    const entryId = randomUUID()
    try {
      const history = await appendVideoHistory({
        id: entryId,
        createdAt: Date.now(),
        mode: effective.mode,
        model: effective.model,
        prompt: effective.prompt,
        aspectRatio: effective.aspectRatio,
        resolution: effective.resolution,
        seconds: effective.seconds,
        files: result.videos.map(video => ({
          bytes: video.bytes,
          mime: video.mime,
          ...video.duration === undefined ? {} : { duration: video.duration },
          ...video.poster === undefined ? {} : { poster: video.poster },
          ...video.revisedPrompt === undefined ? {} : { revisedPrompt: video.revisedPrompt },
        })),
        ...request.refName === undefined ? {} : { refName: request.refName },
        ...channel.id === undefined ? {} : { channelId: channel.id },
        channel: channel.name,
        ...plan === undefined ? {} : { plan },
        // Persisted, not just echoed: the canvas reopens long after this task
        // row is gone, and without the lineage a finished clip it can no longer
        // claim a placeholder for looks like a lost render.
        ...request.canvas === undefined ? {} : { canvas: request.canvas },
      })
      // The engine's bytes are not serializable; hand back the stored URLs.
      const stored = history.find(entry => entry.id === entryId)
      return {
        videos: stored?.videos ?? [],
        history,
        ...plan === undefined ? {} : { plan },
      }
    } catch (error) {
      // The render already happened and was paid for, so never discard it just
      // because the local write failed: fall back to the provider's own URL so
      // the user can still watch and save the clip, and report the failure.
      return {
        videos: result.videos.map(video => ({
          url: video.sourceUrl,
          mime: video.mime,
          ...video.duration === undefined ? {} : { duration: video.duration },
          ...video.poster === undefined ? {} : { poster: video.poster },
        })),
        historyError: error instanceof Error ? error.message : String(error),
        ...plan === undefined ? {} : { plan },
      }
    }
  }

  /**
   * The chat model the code path draws with: the DSH host's own conversation
   * model, which is the only chat model this plugin has.
   */
  private codeProvider(): { target: ChatTarget; complete: CodeChatCompleter } {
    const host = this.hostChat
    if (host === undefined || !host.available()) {
      throw new CodeRenderError(
        '没有可用的对话模型：代码生成需要 DSH 对话面板里已接入的模型。请选择模型后重试，或切回模型生成。',
        'code-no-chat-model',
      )
    }
    return {
      target: { model: host.label() },
      complete: async options => await host.complete(options satisfies ChatOptions),
    }
  }

  /**
   * Render one clip through the code path and persist it like any other clip.
   *
   * The persistence step deliberately mirrors the model path field for field
   * (mode / prompt / aspectRatio / resolution / seconds / files) and only adds
   * `renderer: 'code'`. Downstream — the canvas placeholder, the clip history,
   * favoriting, stitching, the timeline — cannot tell the two apart, which is
   * the whole requirement.
   */
  private async runVideoCode(request: VideoGenerateRequest, signal?: AbortSignal): Promise<VideoGenerateResult> {
    const provider = this.codeProvider()
    const config = provider.target
    const outcome = await runCodeRender(
      {
        kind: 'video',
        prompt: request.prompt,
        resolution: request.resolution,
        aspectRatio: request.aspectRatio,
        seconds: request.seconds,
        fps: CODE_RENDER_FPS,
        model: config.model,
        ...request.renderSource === undefined ? {} : { source: request.renderSource },
      },
      config,
      provider.complete,
      { ...signal === undefined ? {} : { signal }, persist: false },
    )
    const entryId = randomUUID()
    const duration = outcome.seconds ?? request.seconds
    try {
      const history = await appendVideoHistory({
        id: entryId,
        createdAt: Date.now(),
        mode: request.mode,
        model: config.model,
        prompt: request.prompt.trim(),
        aspectRatio: request.aspectRatio,
        resolution: request.resolution,
        seconds: duration,
        files: [{ bytes: outcome.bytes, mime: outcome.kind === 'video' ? 'video/mp4' : 'image/png', duration }],
        renderer: 'code',
        ...request.channel === undefined ? {} : { channel: request.channel },
        ...request.canvas === undefined ? {} : { canvas: request.canvas },
      })
      const stored = history.find(entry => entry.id === entryId)
      return {
        videos: stored?.videos ?? [],
        history,
        renderer: 'code',
        renderSource: outcome.source,
        degraded: outcome.degraded,
        ...outcome.degradedReason === undefined ? {} : { degradedReason: outcome.degradedReason },
      }
    } catch (error) {
      // The render already succeeded; never discard it because the local write
      // failed. There is no provider URL to fall back to here, so the failure
      // is reported plainly instead of pretending a clip exists.
      return {
        videos: [],
        historyError: error instanceof Error ? error.message : String(error),
        renderer: 'code',
        renderSource: outcome.source,
        degraded: outcome.degraded,
        ...outcome.degradedReason === undefined ? {} : { degradedReason: outcome.degradedReason },
      }
    }
  }

  /**
   * Render one still through the code path and persist it into the image
   * history — the same store the model path writes, so the canvas uploads it,
   * the gallery can favorite it, and an edit can reference it.
   */
  private async runImageCode(request: GenerateRequest, signal?: AbortSignal): Promise<GenerateResult> {
    const provider = this.codeProvider()
    const config = provider.target
    const { resolution, aspectRatio } = stillShape(request.size, request.quality)
    const outcome = await runCodeRender(
      {
        kind: 'image',
        prompt: request.prompt,
        resolution,
        aspectRatio,
        model: config.model,
        ...request.renderSource === undefined ? {} : { source: request.renderSource },
      },
      config,
      provider.complete,
      { ...signal === undefined ? {} : { signal }, persist: false },
    )
    const images: GeneratedImage[] = [{ b64: outcome.bytes.toString('base64'), mime: 'image/png' }]
    // The entry id has to be known BEFORE the append: the caller echoes it back
    // as `embedId` so an Agent tool can resolve the files this write produced.
    const entryId = randomUUID()
    try {
      const history = await this.history.append({
        id: entryId,
        createdAt: Date.now(),
        mode: request.mode,
        model: config.model,
        prompt: request.prompt.trim(),
        size: `${outcome.width}x${outcome.height}`,
        quality: 'code',
        detail: request.detail,
        n: 1,
        images,
        renderer: 'code',
        ...request.refName === undefined ? {} : { refName: request.refName },
        ...request.canvas === undefined ? {} : { canvas: request.canvas },
      })
      return {
        images,
        // Only when the store really lists this entry: a write that silently
        // dropped it must not hand out paths that are not on disk.
        ...history.some(entry => entry.id === entryId) ? { embedId: entryId } : {},
        history,
        renderer: 'code',
        renderSource: outcome.source,
        degraded: outcome.degraded,
        ...outcome.degradedReason === undefined ? {} : { degradedReason: outcome.degradedReason },
      }
    } catch (error) {
      return {
        images,
        historyError: error instanceof Error ? error.message : String(error),
        renderer: 'code',
        renderSource: outcome.source,
        degraded: outcome.degraded,
        ...outcome.degradedReason === undefined ? {} : { degradedReason: outcome.degradedReason },
      }
    }
  }

  async run(request: GenerateRequest, signal?: AbortSignal): Promise<GenerateResult> {
    // The code path needs no image model, so it is resolved before any channel
    // lookup: requiring a configured image channel here would be a lie.
    if (request.renderer === 'code') return await this.runImageCode(request, signal)
    const view = this.resolve()
    const channel = view.channels.find(candidate => candidate.id === request.channelId)
      ?? view.channels.find(candidate => candidate.id === view.defaultChannelId)
      ?? view.channels[0]
    if (channel === undefined) {
      throw new ImageGenError('当前账号没有可用的生图模型：请确认已登录，且账号有图像模型权限', 'no-channels')
    }
    const result = await generateImage(
      { apiUrl: channel.apiUrl, apiKey: await apiKeyOf(channel), apiUrlFull: channel.apiUrlFull, protocol: channel.protocol, channelName: channel.name } satisfies UpstreamConfig,
      request,
      { signal },
    )
    // A layered decomposition returns the recomposed page first, then the
    // transparent layers in model order. Label them once, host-side, so the
    // result board, history preview and downloads all agree on what each file is.
    const images = request.workflow === 'layers'
      ? result.images.map((image, index) => ({
          ...image,
          label: index === 0 ? '合成图' : `图层 ${index}`,
        }))
      : result.images
    try {
      // Same contract as the code path: the id must exist before the append so
      // the caller can echo it back as `embedId` and resolve the written files.
      const entryId = randomUUID()
      const history = await this.history.append({
        id: entryId,
        createdAt: Date.now(),
        mode: request.mode,
        model: request.model,
        prompt: request.prompt,
        size: request.size,
        quality: request.quality,
        detail: request.detail,
        n: request.n,
        ...request.outputFormat === undefined ? {} : { outputFormat: request.outputFormat },
        ...request.frameCount === undefined ? {} : { frameCount: request.frameCount },
        ...request.frameDurationMs === undefined ? {} : { frameDurationMs: request.frameDurationMs },
        images,
        ...request.refName === undefined ? {} : { refName: request.refName },
        ...request.channelId === undefined ? {} : { channelId: request.channelId },
        ...request.channel === undefined ? {} : { channel: request.channel },
        ...request.comparisonId === undefined ? {} : { comparisonId: request.comparisonId },
        ...request.comparisonModels === undefined ? {} : { comparisonModels: request.comparisonModels },
        ...request.workflow === undefined ? {} : { workflow: request.workflow },
        ...request.layers === undefined ? {} : { layers: request.layers },
        ...request.promptExtend === undefined ? {} : { promptExtend: request.promptExtend },
        ...request.projectId === undefined ? {} : { projectId: request.projectId },
        ...request.projectName === undefined ? {} : { projectName: request.projectName },
        ...request.slotKey === undefined ? {} : { slotKey: request.slotKey },
        ...request.slotLabel === undefined ? {} : { slotLabel: request.slotLabel },
        ...request.canvas === undefined ? {} : { canvas: request.canvas },
      })
      return {
        ...result,
        images,
        ...history.some(entry => entry.id === entryId) ? { embedId: entryId } : {},
        history,
      }
    } catch (error) {
      return { ...result, historyError: error instanceof Error ? error.message : String(error) }
    }
  }
}

/**
 * Frame rate the code path renders at.
 *
 * Fixed rather than user-facing: the model path's clip length is provider-
 * defined, so exposing fps here would add a knob no model path has. Everything
 * the user DOES choose — aspect ratio, resolution tier, seconds — is honoured.
 */
const CODE_RENDER_FPS = 30

/**
 * Map the panel's image size/quality vocabulary onto a code render.
 *
 * The panel speaks `size: 'auto' | '1:1' | '3:4' | ...` and
 * `quality: 'auto' | '1k' | '2k' | '4k'`; the renderer speaks pixels. 'auto'
 * falls back to a square, which is what an unset image model would produce.
 */
function stillShape(size: string, quality: string): { resolution: VideoResolution; aspectRatio: string } {
  const aspectRatio = size === 'auto' || size.trim() === '' ? '1:1' : size.trim()
  const resolution: VideoResolution = quality === '1k' ? '720P' : '1080P'
  return { resolution, aspectRatio }
}
