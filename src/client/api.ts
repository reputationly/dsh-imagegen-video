/**
 * Browser-side API client for the /api/dsh-imagegen route family. The only
 * data access path the panel uses — plain fetch, same origin.
 */

import { GATEWAY_API, type GatewayCatalogSnapshot, MODEL_API, CANVAS_API, CANVAS_SKILL_API, CODE_RENDER_API, CONVERSATION_IMAGE_API, DATA_FOLDER_API, DIAGNOSTICS_API, GALLERY_API, GENERATE_API, HISTORY_API, LISTING_COPY_API, ECOMMERCE_LINK_API, PROMPT_ENHANCE_API, SIGNALS_API, TASK_API, TEMPLATE_FAVORITES_API, TEMPLATES_API, VIDEO_API, MUSIC_API, VOICE_API, UPDATE_API, type CanvasAssetRef, type UpdateInfo, type CanvasDocument, type CanvasFilePreview, type CanvasLayerPlan, type CanvasSkillCatalog, type CanvasSkillConfigApplyRequest, type CanvasSkillConfigApplyResult, type CanvasSkillConfigSaveRequest, type CanvasSkillConfigSaveResult, type CanvasSkillInstallRequest, type CanvasSkillInstallResult, type CanvasSkillLibrary, type CanvasSkillRemoveResult, type CanvasSkillRunRequest, type CanvasSkillTask, type CanvasProposal, type CanvasSummary, type CodeRenderResponse, type CodeTarget, type DiagnosticEntry, type GenerateRequest, type GenerateResult, type ListingCopyRequest, type ListingCopyResult, type EcommerceLinkResult, type GenerationTask, type GenerationTaskSummary, type HistoryEntry, type HistoryEntryInput, type PptRunRequest, type PptRuntimeStatus, type SignalReportSummary, type TemplateCase, type TemplateFavorite, type TemplateListResult, type TemplateRefreshResult, type TemplateSample, type VideoDirectorPlan, type VideoGenerateRequest, type VideoGenerateResult, type VideoHistoryEntry, type VideoTask, type VideoTaskSummary, type MusicGenerateRequest, type MusicHistoryEntry, type MusicTask, type MusicTaskSummary, type SpeechGenerateRequest, type SpeechHistoryEntry, type SpeechModelInfo, type SpeechTask, type SpeechTaskSummary, type VoiceDramaProject, type VoiceRecord, type MusicVideoTarget, type StageFrameUpload, type StageEncodeResult } from '../protocol.ts'
// The bundle contract lives in its own module rather than in `protocol.ts`,
// because the host is the one that builds and parses bundles and only the
// client's two thin wrappers need the constants. Importing it directly keeps
// `protocol.ts` from becoming a barrel that every new feature widens.
import { CANVAS_BUNDLE_API, type CanvasBundle, type CanvasBundleUnresolved } from '../canvas-bundle.ts'
import type { DramaProjectRead } from '../protocol.ts'
import { activeImageGenLanguage } from './helpers.ts'

/** Error carrying the route's JSON error message. */
export class ImageGenApiError extends Error {
  /** Stable wire code from the host. */
  readonly code: string
  /**
   * The rest of the route's envelope. Kept because some failures are actionable
   * only with a field the message alone drops — a channel validation error
   * names the field that blocked the save, and a message string is not somewhere
   * to put it without making the copy unreadable.
   */
  readonly details: Record<string, unknown>

  constructor(message: string, code = 'generate-failed', details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'ImageGenApiError'
    this.code = code
    this.details = details
  }
}

/** Parse the { ok, ... } envelope or throw an ImageGenApiError. */
async function readEnvelope<T>(response: Response): Promise<T> {
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new ImageGenApiError(`HTTP ${response.status}: invalid JSON response`)
  }
  if (body === null || typeof body !== 'object') {
    throw new ImageGenApiError(`HTTP ${response.status}: malformed response`)
  }
  const record = body as { ok?: unknown; message?: unknown; code?: unknown }
  if (record.ok !== true) {
    const { ok: _ok, message: _message, code: _code, ...details } = body as Record<string, unknown>
    throw new ImageGenApiError(
      typeof record.message === 'string' ? record.message : `HTTP ${response.status}`,
      typeof record.code === 'string' ? record.code : 'generate-failed',
      details,
    )
  }
  return body as T
}

/** The browser half's data entry point. */
export class ImageGenApi {
  /** Submit a standalone image-to-PPT conversion. */
  async pptRun(request: Omit<PptRunRequest, 'language'>): Promise<CanvasSkillTask> {
    const response = await fetch(CANVAS_SKILL_API.pptRun, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, language: activeImageGenLanguage() }),
    })
    return (await readEnvelope<{ ok: true; task: CanvasSkillTask }>(response)).task
  }

  /** Conversion history, including runs from before a reload. */
  async pptTasks(): Promise<CanvasSkillTask[]> {
    return (await readEnvelope<{ ok: true; tasks: CanvasSkillTask[] }>(
      await fetch(CANVAS_SKILL_API.pptTasks, { method: 'POST' }),
    )).tasks
  }

  /** Check (or install) the isolated editppt runtime. */
  async pptRuntime(install = false): Promise<PptRuntimeStatus> {
    const response = await fetch(CANVAS_SKILL_API.pptRuntime, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ install }),
    })
    return (await readEnvelope<{ ok: true; runtime: PptRuntimeStatus }>(response)).runtime
  }
  /**
   * 读取网关媒体目录快照（宿主已缓存，不触发网络）。
   * @returns 工作台顶部状态条与模型列表要用的快照。
   */
  async gatewayCatalog(): Promise<GatewayCatalogSnapshot> {
    return (await readEnvelope<{ ok: true; snapshot: GatewayCatalogSnapshot }>(await fetch(GATEWAY_API.catalog))).snapshot
  }

  /**
   * 触发一次目录刷新并返回刷新后的快照。
   * @returns 刷新后的快照；失败原因写在 `status` 与 `error` 里，不抛异常。
   */
  async gatewayRefresh(): Promise<GatewayCatalogSnapshot> {
    const response = await fetch(GATEWAY_API.refresh, { method: 'POST' })
    return (await readEnvelope<{ ok: true; snapshot: GatewayCatalogSnapshot }>(response)).snapshot
  }

  /**
   * 检查当前创作插件是否有新版本（只提醒，不替代小助手的升级流程）。
   * 查询失败会抛出带后端 code 的 ImageGenApiError，由调用方决定是静默重试
   * 还是显示“暂时无法检查更新”。
   */
  async updateCheck(): Promise<UpdateInfo> {
    const response = await fetch(UPDATE_API.check, { method: 'POST' })
    return (await readEnvelope<{ ok: true; update: UpdateInfo }>(response)).update
  }

  /** Forward one generate request to the host proxy. */
  async generate(request: GenerateRequest): Promise<GenerateResult> {
    const response = await fetch(GENERATE_API, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    })
    const body = await readEnvelope<{ ok: true; images: GenerateResult['images']; history?: HistoryEntry[]; historyError?: string; renderer?: 'model' | 'code'; renderSource?: string; degraded?: boolean; degradedReason?: string }>(response)
    return {
      images: body.images,
      ...body.history === undefined ? {} : { history: body.history },
      ...body.historyError === undefined ? {} : { historyError: body.historyError },
      ...body.renderer === undefined ? {} : { renderer: body.renderer },
      ...body.renderSource === undefined ? {} : { renderSource: body.renderSource },
      ...body.degraded === undefined ? {} : { degraded: body.degraded },
      ...body.degradedReason === undefined ? {} : { degradedReason: body.degradedReason },
    }
  }

  /**
   * Submit one video generation and wait for the finished clip.
   *
   * Unlike `generate`, the response carries no bytes: the host persisted the
   * clip and answers with servable URLs. Video rendering takes minutes, so the
   * panel normally uses `videoTaskSubmit` + polling instead of blocking here.
   */
  async videoGenerate(request: VideoGenerateRequest): Promise<VideoGenerateResult> {
    const response = await fetch(VIDEO_API.generate, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    })
    const body = await readEnvelope<{ ok: true; videos: VideoGenerateResult['videos']; history?: VideoHistoryEntry[]; historyError?: string }>(response)
    return {
      videos: body.videos,
      ...body.history === undefined ? {} : { history: body.history },
      ...body.historyError === undefined ? {} : { historyError: body.historyError },
    }
  }

  /**
   * Preview a code render: pixel size, frame count, and whether this machine
   * has an ffmpeg to encode with.
   *
   * Read-only and free: no model call, no frame drawn. The composer uses it to
   * warn about a missing dependency BEFORE a chat model is asked to write code
   * that then cannot be encoded.
   */
  async codeProbe(input: { kind: CodeTarget; resolution?: string; aspectRatio?: string; seconds?: number; fps?: number }): Promise<CodeRenderResponse> {
    const response = await fetch(CODE_RENDER_API.probe, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    return (await readEnvelope<{ ok: true; probe: CodeRenderResponse }>(response)).probe
  }

  async videoTaskSubmit(request: VideoGenerateRequest): Promise<VideoTask> {
    const response = await fetch(VIDEO_API.submit, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) })
    return (await readEnvelope<{ ok: true; task: VideoTask }>(response)).task
  }

  async videoTaskList(): Promise<VideoTaskSummary[]> {
    const response = await fetch(VIDEO_API.list, { method: 'POST' })
    return (await readEnvelope<{ ok: true; tasks: VideoTaskSummary[] }>(response)).tasks
  }

  async videoTaskGet(id: string): Promise<VideoTask> {
    const response = await fetch(VIDEO_API.get, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; task: VideoTask }>(response)).task
  }

  async videoTaskCancel(id: string): Promise<VideoTask> {
    const response = await fetch(VIDEO_API.cancel, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; task: VideoTask }>(response)).task
  }

  async videoTaskRetry(id: string): Promise<VideoTask> {
    const response = await fetch(VIDEO_API.retry, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; task: VideoTask }>(response)).task
  }

  /**
   * Favorite one finished clip into the gallery.
   *
   * Names the video-history entry, never the bytes: the host resolves and
   * copies the file itself, so this stays a small JSON call regardless of clip
   * size.
   */
  async galleryAppendVideo(input: { entryId: string; tags?: string[] }): Promise<HistoryEntry[]> {
    const response = await fetch(GALLERY_API.video, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[]; added: boolean }>(response)
    return body.entries
  }

  async videoHistoryList(): Promise<VideoHistoryEntry[]> {
    const response = await fetch(VIDEO_API.historyList, { method: 'POST' })
    return (await readEnvelope<{ ok: true; entries: VideoHistoryEntry[] }>(response)).entries
  }

  async videoHistoryRemove(id: string): Promise<VideoHistoryEntry[]> {
    const response = await fetch(VIDEO_API.historyRemove, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; entries: VideoHistoryEntry[] }>(response)).entries
  }

  async videoHistoryClear(): Promise<VideoHistoryEntry[]> {
    const response = await fetch(VIDEO_API.historyClear, { method: 'POST' })
    return (await readEnvelope<{ ok: true; entries: VideoHistoryEntry[] }>(response)).entries
  }

  async musicTaskSubmit(request: MusicGenerateRequest): Promise<MusicTask> {
    const response = await fetch(MUSIC_API.submit, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) })
    return (await readEnvelope<{ ok: true; task: MusicTask }>(response)).task
  }

  async musicTaskList(): Promise<MusicTaskSummary[]> {
    const response = await fetch(MUSIC_API.list, { method: 'POST' })
    return (await readEnvelope<{ ok: true; tasks: MusicTaskSummary[] }>(response)).tasks
  }

  async musicTaskCancel(id: string): Promise<void> {
    const response = await fetch(MUSIC_API.cancel, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    await readEnvelope<{ ok: true }>(response)
  }

  async musicTaskRetry(id: string, alternate = false): Promise<MusicTask> {
    const response = await fetch(MUSIC_API.retry, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, ...alternate ? { alternate: true } : {} }) })
    return (await readEnvelope<{ ok: true; task: MusicTask }>(response)).task
  }

  async musicWriteLyrics(input: { topic: string; language?: string; style?: string }): Promise<string> {
    const response = await fetch(MUSIC_API.writeLyrics, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
    return (await readEnvelope<{ ok: true; lyrics: string }>(response)).lyrics
  }

  async musicHistoryList(): Promise<MusicHistoryEntry[]> {
    const response = await fetch(MUSIC_API.historyList, { method: 'POST' })
    return (await readEnvelope<{ ok: true; entries: MusicHistoryEntry[] }>(response)).entries
  }

  async musicHistoryRemove(id: string): Promise<MusicHistoryEntry[]> {
    const response = await fetch(MUSIC_API.historyRemove, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; entries: MusicHistoryEntry[] }>(response)).entries
  }

  async musicHistoryClear(): Promise<MusicHistoryEntry[]> {
    const response = await fetch(MUSIC_API.historyClear, { method: 'POST' })
    return (await readEnvelope<{ ok: true; entries: MusicHistoryEntry[] }>(response)).entries
  }

  async musicLyricsTimingStatus(): Promise<{ available: boolean; providerId?: string; phase?: string; completedBytes?: number; totalBytes?: number }> {
    const response = await fetch(MUSIC_API.lyricsTimingStatus, { method: 'POST' })
    return await readEnvelope<{ ok: true; available: boolean; providerId?: string; phase?: string; completedBytes?: number; totalBytes?: number }>(response)
  }

  async musicLyricsTranscribe(entryId: string, chunk: { offsetSeconds: number; wavBase64: string }): Promise<readonly { start: number; end: number; text: string; tokens: readonly { t: number; token: string }[] }[]> {
    const response = await fetch(MUSIC_API.lyricsTimingTranscribe, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entryId, ...chunk }) })
    return (await readEnvelope<{ ok: true; segments: { start: number; end: number; text: string; tokens: readonly { t: number; token: string }[] }[] }>(response)).segments
  }

  async musicLyricsTiming(entryId: string, segments: readonly { start: number; end: number; text: string; tokens: readonly { t: number; token: string }[] }[]): Promise<MusicHistoryEntry[]> {
    const response = await fetch(MUSIC_API.lyricsTiming, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entryId, segments }) })
    return (await readEnvelope<{ ok: true; entries: MusicHistoryEntry[] }>(response)).entries
  }

  async musicLyricsTimingOffset(entryId: string, offsetSeconds: number): Promise<MusicHistoryEntry[]> {
    const response = await fetch(MUSIC_API.lyricsTiming, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entryId, offsetSeconds }) })
    return (await readEnvelope<{ ok: true; entries: MusicHistoryEntry[] }>(response)).entries
  }

  /**
   * Mix one generated score onto the clip it was written for.
   *
   * Only the entry and the mode travel: the host reads the target clip from the
   * score's own history row, so one score can never be spliced onto some other
   * video by a hand-built request.
   */
  async musicMixVideo(entryId: string, mode: 'mix' | 'replace'): Promise<{ entryId: string; video: { url: string; mime: string; duration?: number } }> {
    const response = await fetch(MUSIC_API.mixVideo, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ musicEntryId: entryId, mode }) })
    const body = await readEnvelope<{ ok: true; entryId: string; video: { url: string; mime: string; duration?: number } }>(response)
    return { entryId: body.entryId, video: body.video }
  }

  /**
   * Copy one music history entry's first audio into the canvas asset library.
   *
   * The host does the copying, so the bytes never travel through the browser as
   * base64 and the resulting node references a content-addressed canvas asset.
   */
  async musicCanvasImport(entryId: string): Promise<CanvasAssetRef> {
    const response = await fetch(MUSIC_API.canvasImport, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entryId }) })
    return (await readEnvelope<{ ok: true; asset: CanvasAssetRef }>(response)).asset
  }

  async voiceModels(refresh = false): Promise<SpeechModelInfo[]> {
    const response = await fetch(VOICE_API.models, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refresh }) })
    return (await readEnvelope<{ ok: true; models: SpeechModelInfo[] }>(response)).models
  }

  async voiceEstimate(request: SpeechGenerateRequest): Promise<{ chunks: number; candidates: number; priceCny: number; maxChars: number }> {
    const response = await fetch(VOICE_API.estimate, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) })
    return (await readEnvelope<{ ok: true; estimate: { chunks: number; candidates: number; priceCny: number; maxChars: number } }>(response)).estimate
  }

  async voiceTaskSubmit(request: SpeechGenerateRequest): Promise<SpeechTask> {
    const response = await fetch(VOICE_API.submit, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) })
    return (await readEnvelope<{ ok: true; task: SpeechTask }>(response)).task
  }

  async voiceTaskList(): Promise<SpeechTaskSummary[]> {
    const response = await fetch(VOICE_API.list, { method: 'POST' })
    return (await readEnvelope<{ ok: true; tasks: SpeechTaskSummary[] }>(response)).tasks
  }

  async voiceTaskCancel(id: string): Promise<void> {
    const response = await fetch(VOICE_API.cancel, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    await readEnvelope<{ ok: true }>(response)
  }

  async voiceHistoryList(): Promise<SpeechHistoryEntry[]> {
    const response = await fetch(VOICE_API.historyList, { method: 'POST' })
    return (await readEnvelope<{ ok: true; entries: SpeechHistoryEntry[] }>(response)).entries
  }

  async voiceHistoryRemove(id: string): Promise<SpeechHistoryEntry[]> {
    const response = await fetch(VOICE_API.historyRemove, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; entries: SpeechHistoryEntry[] }>(response)).entries
  }

  async voiceHistoryClear(): Promise<SpeechHistoryEntry[]> {
    const response = await fetch(VOICE_API.historyClear, { method: 'POST' })
    return (await readEnvelope<{ ok: true; entries: SpeechHistoryEntry[] }>(response)).entries
  }

  async voiceList(): Promise<VoiceRecord[]> {
    const response = await fetch(VOICE_API.voicesList, { method: 'POST' })
    return (await readEnvelope<{ ok: true; voices: VoiceRecord[] }>(response)).voices
  }

  async voiceCreate(input: { mode: 'upload' | 'take' | 'project-auto'; name: string; refText?: string; audioDataUrl?: string; trimStart?: number; trimEnd?: number; takeId?: string; tags?: string[]; source?: 'clone' | 'design' | 'take'; designInstruction?: string; projectId?: string; role?: string }): Promise<VoiceRecord> {
    const response = await fetch(VOICE_API.voicesCreate, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
    return (await readEnvelope<{ ok: true; voice: VoiceRecord }>(response)).voice
  }

  async voiceUpdate(id: string, patch: { name?: string; tags?: string[]; refText?: string; presets?: VoiceRecord['presets'] }): Promise<VoiceRecord[]> {
    const response = await fetch(VOICE_API.voicesUpdate, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, ...patch }) })
    return (await readEnvelope<{ ok: true; voices: VoiceRecord[] }>(response)).voices
  }

  async voiceRemove(id: string): Promise<VoiceRecord[]> {
    const response = await fetch(VOICE_API.voicesRemove, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; voices: VoiceRecord[] }>(response)).voices
  }

  async voiceProjectsList(): Promise<VoiceDramaProject[]> {
    const response = await fetch(VOICE_API.projectsList, { method: 'POST' })
    return (await readEnvelope<{ ok: true; projects: VoiceDramaProject[] }>(response)).projects
  }

  async voiceProjectReanchor(input: { projectId: string; role: string; takeId: string }): Promise<VoiceDramaProject> {
    const response = await fetch(VOICE_API.projectReanchor, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
    return (await readEnvelope<{ ok: true; project: VoiceDramaProject }>(response)).project
  }

  async voiceProjectSave(project: Omit<VoiceDramaProject, 'createdAt' | 'updatedAt'>): Promise<VoiceDramaProject> {
    const response = await fetch(VOICE_API.projectsSave, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(project) })
    return (await readEnvelope<{ ok: true; project: VoiceDramaProject }>(response)).project
  }

  async voiceCanvasImport(takeId: string): Promise<CanvasAssetRef> {
    const response = await fetch(VOICE_API.canvasImport, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ takeId }) })
    return (await readEnvelope<{ ok: true; asset: CanvasAssetRef }>(response)).asset
  }

  async voiceMixVideo(takeId: string, mode: 'mix' | 'replace', video: MusicVideoTarget): Promise<{ entryId: string; video: { url: string; mime: string; duration?: number } }> {
    const response = await fetch(VOICE_API.mixVideo, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ takeId, mode, video }) })
    const body = await readEnvelope<{ ok: true; entryId: string; video: { url: string; mime: string; duration?: number } }>(response)
    return { entryId: body.entryId, video: body.video }
  }

  /** Mix a canvas audio file asset into a video without needing a speech-history take. */
  async voiceMixVideoAsset(assetId: string, mode: 'mix' | 'replace', video: MusicVideoTarget): Promise<{ entryId: string; video: { url: string; mime: string; duration?: number } }> {
    const response = await fetch(VOICE_API.mixVideo, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ audioAssetId: assetId, mode, video }) })
    const body = await readEnvelope<{ ok: true; entryId: string; video: { url: string; mime: string; duration?: number } }>(response)
    return { entryId: body.entryId, video: body.video }
  }

  async voiceMixMusic(takeId: string, musicEntryId: string, musicVolume = 0.25): Promise<{ entryId?: string; entry?: SpeechHistoryEntry }> {
    const response = await fetch(VOICE_API.mixMusic, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ takeId, musicEntryId, musicVolume }) })
    return await readEnvelope<{ ok: true; entryId?: string; entry?: SpeechHistoryEntry }>(response)
  }

  /** Render the current locked takes to one audition mixdown. Binary on success, JSON on failure. */
  async voiceDramaPreview(input: { lines: VoiceDramaProject['lines'] }): Promise<Blob> {
    const response = await fetch(VOICE_API.dramaPreview, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
    if ((response.headers.get('content-type') ?? '').includes('audio/')) return await response.blob()
    await readEnvelope(response)
    throw new ImageGenApiError('预览合成失败', 'voice-preview-failed')
  }

  /** Download a drama export ZIP. The route answers binary on success and JSON on failure. */
  async voiceDramaExport(input: { name: string; lines: VoiceDramaProject['lines']; projectId?: string }): Promise<Blob> {
    const response = await fetch(VOICE_API.dramaExport, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
    if ((response.headers.get('content-type') ?? '').includes('application/zip')) return await response.blob()
    await readEnvelope(response)
    throw new ImageGenApiError('导出失败', 'voice-export-failed')
  }

  /**
   * Preview the director plan for a request without rendering it.
   *
   * Runs the same planning code the submit path runs, so what the user sees
   * here is exactly what a submit with `plan: true` will send.
   */
  async videoPlan(request: VideoGenerateRequest): Promise<VideoDirectorPlan> {
    const response = await fetch(VIDEO_API.plan, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    })
    return (await readEnvelope<{ ok: true; plan: VideoDirectorPlan }>(response)).plan
  }

  /** Ask the configured chat model to expand a concise image prompt. */
  async enhancePrompt(prompt: string): Promise<string> {
    const response = await fetch(PROMPT_ENHANCE_API.enhance, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt }),
    })
    const body = await readEnvelope<{ ok: true; prompt: string }>(response)
    return body.prompt
  }

  /** Polish one existing generation prompt through the configured chat model. */
  async polishPrompt(prompt: string): Promise<string> {
    const response = await fetch(PROMPT_ENHANCE_API.enhance, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt, mode: 'polish' }),
    })
    const body = await readEnvelope<{ ok: true; prompt: string }>(response)
    return body.prompt
  }

  /** Rewrite a brief into the Figma-style JSON layout prompt for exact design generation. */
  async enhanceDesignLayout(prompt: string, aspectRatio: string): Promise<string> {
    const response = await fetch(PROMPT_ENHANCE_API.enhance, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt, mode: 'design', aspectRatio }),
    })
    const body = await readEnvelope<{ ok: true; prompt: string }>(response)
    return body.prompt
  }

  /** Extract product facts from a pasted store link (host-side fetch, task-26). */
  async fetchEcommerceLink(url: string): Promise<EcommerceLinkResult> {
    const response = await fetch(ECOMMERCE_LINK_API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }) })
    return await readEnvelope<EcommerceLinkResult>(response)
  }

  /** Generate marketplace listing copy from the product draft (task-20). */
  async listingCopy(request: ListingCopyRequest): Promise<ListingCopyResult> {
    const response = await fetch(LISTING_COPY_API, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    })
    return (await readEnvelope<ListingCopyResult>(response))
  }

  /** Stage a generated image as a durable reference for `/edit_image`. */
  async attachConversationImage(sessionId: string, dataUrl: string, name: string): Promise<void> {
    const response = await fetch(CONVERSATION_IMAGE_API, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, dataUrl, name }),
    })
    await readEnvelope<{ ok: true }>(response)
  }

  async taskSubmit(request: GenerateRequest): Promise<GenerationTask> {
    const response = await fetch(TASK_API.submit, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) })
    return (await readEnvelope<{ ok: true; task: GenerationTask }>(response)).task
  }

  async taskList(): Promise<GenerationTaskSummary[]> {
    const response = await fetch(TASK_API.list, { method: 'POST' })
    return (await readEnvelope<{ ok: true; tasks: GenerationTaskSummary[] }>(response)).tasks
  }

  /** Fetch one task with its reference image and completed result payload. */
  async taskGet(id: string): Promise<GenerationTask> {
    const response = await fetch(TASK_API.get, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; task: GenerationTask }>(response)).task
  }

  async taskCancel(id: string): Promise<GenerationTask> {
    const response = await fetch(TASK_API.cancel, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; task: GenerationTask }>(response)).task
  }

  async taskRetry(id: string): Promise<GenerationTask> {
    const response = await fetch(TASK_API.retry, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; task: GenerationTask }>(response)).task
  }

  /**
   * The retained record of upstream attempts (#38). Read after a failure to
   * see which address was called, what came back, and how long it took.
   */
  async diagnosticsList(): Promise<DiagnosticEntry[]> {
    const response = await fetch(DIAGNOSTICS_API.list, { method: 'POST' })
    return (await readEnvelope<{ ok: true; entries: DiagnosticEntry[] }>(response)).entries
  }

  /** Drop the retained attempts. */
  async diagnosticsClear(): Promise<void> {
    const response = await fetch(DIAGNOSTICS_API.clear, { method: 'POST' })
    await readEnvelope<{ ok: true }>(response)
  }

  /**
   * Record one behaviour signal (self-evolution L0).
   *
   * Sent for a rating the user clicked. The automatic kinds — retry, delete,
   * failure — are recorded host-side, because the host already holds the model
   * and mode at the moment they happen and the browser can only send what it
   * happens to remember.
   */
  async signalRecord(input: {
    kind: 'retry' | 'delete' | 'failure' | 'rating'
    pipeline: 'image' | 'video' | 'canvas' | 'skill'
    model?: string
    channel?: string
    mode?: string
    prompt?: string
    hasReference?: boolean
    failureCode?: string
    reason?: 'unlike' | 'text' | 'slow' | 'misread'
    nonce?: string
    source?: 'auto' | 'user'
  }): Promise<boolean> {
    const response = await fetch(SIGNALS_API.record, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    const body = await readEnvelope<{ ok: boolean }>(response)
    return body.ok
  }

  /** The aggregate report. Read-only; nothing here mutates what it summarises. */
  async signalReport(windowDays?: number): Promise<SignalReportSummary> {
    const response = await fetch(SIGNALS_API.report, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...windowDays === undefined ? {} : { windowDays }, language: activeImageGenLanguage() }),
    })
    return (await readEnvelope<{ ok: true; report: SignalReportSummary }>(response)).report
  }

  /** The same aggregate as a markdown draft the user can copy and file. */
  async signalExport(): Promise<{ markdown: string; title: string }> {
    const response = await fetch(SIGNALS_API.export, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ language: activeImageGenLanguage() }),
    })
    return await readEnvelope<{ ok: true; markdown: string; title: string }>(response)
  }

  /** Delete every retained signal. The user's data: explicit request only. */
  async signalClear(): Promise<void> {
    const response = await fetch(SIGNALS_API.clear, { method: 'POST' })
    await readEnvelope<{ ok: true }>(response)
  }

  /** List the host-persisted history (newest first). */
  async historyList(): Promise<HistoryEntry[]> {
    const response = await fetch(HISTORY_API.list, { method: 'POST' })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[] }>(response)
    return body.entries
  }

  /** Remove one history entry by id. */
  async historyRemove(id: string): Promise<HistoryEntry[]> {
    const response = await fetch(HISTORY_API.remove, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[] }>(response)
    return body.entries
  }

  /** Clear the entire history. */
  async historyClear(): Promise<HistoryEntry[]> {
    const response = await fetch(HISTORY_API.clear, { method: 'POST' })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[] }>(response)
    return body.entries
  }

  async modelList(): Promise<Array<{ id: string; name: string; createdAt: number; file: string; mime: string }>> { return (await readEnvelope<{ ok: true; models: Array<{ id: string; name: string; createdAt: number; file: string; mime: string }> }>(await fetch(MODEL_API.list, { method: 'POST' }))).models }
  /** Read one saved model back as a data URL, for an edit request's reference. */
  async modelImage(id: string): Promise<string> {
    const response = await fetch(`${MODEL_API.image}/${encodeURIComponent(id)}`)
    const blob = await response.blob()
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(blob)
    })
  }

  async modelSave(input: { name: string; data: string; mime: string }): Promise<{ id: string; name: string; createdAt: number; file: string; mime: string }> { return (await readEnvelope<{ ok: true; model: { id: string; name: string; createdAt: number; file: string; mime: string } }>(await fetch(MODEL_API.save, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }))).model }

  /** List the host-persisted gallery (newest first) plus its trash. */
  async galleryList(): Promise<{ entries: HistoryEntry[]; trash: HistoryEntry[] }> {
    const response = await fetch(GALLERY_API.list, { method: 'POST' })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[]; trash?: HistoryEntry[] }>(response)
    return { entries: body.entries, trash: body.trash ?? [] }
  }

  /** Append one image to the gallery. The host assigns the id and skips the
   *  append when a content-identical image is already in the gallery. */
  async galleryAppend(entry: HistoryEntryInput): Promise<{ entries: HistoryEntry[]; added: boolean }> {
    const response = await fetch(GALLERY_API.append, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entry }),
    })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[]; added: boolean }>(response)
    return { entries: body.entries, added: body.added }
  }

  /** Move one gallery entry to the trash (soft delete: its files stay). */
  async galleryRemove(id: string): Promise<{ entries: HistoryEntry[]; trash: HistoryEntry[] }> {
    const response = await fetch(GALLERY_API.remove, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[]; trash?: HistoryEntry[] }>(response)
    return { entries: body.entries, trash: body.trash ?? [] }
  }

  /** Bring one trashed entry back into the gallery. */
  async galleryRestore(id: string): Promise<{ entries: HistoryEntry[]; trash: HistoryEntry[] }> {
    const response = await fetch(GALLERY_API.restore, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[]; trash?: HistoryEntry[] }>(response)
    return { entries: body.entries, trash: body.trash ?? [] }
  }

  /** Empty the trash: permanently deletes the files of every trashed entry. */
  async galleryPurge(): Promise<{ entries: HistoryEntry[]; trash: HistoryEntry[] }> {
    const response = await fetch(GALLERY_API.purge, { method: 'POST' })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[]; trash?: HistoryEntry[] }>(response)
    return { entries: body.entries, trash: body.trash ?? [] }
  }

  /** Move every gallery entry to the trash (recoverable for the retention window). */
  async galleryClear(): Promise<{ entries: HistoryEntry[]; trash: HistoryEntry[] }> {
    const response = await fetch(GALLERY_API.clear, { method: 'POST' })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[]; trash?: HistoryEntry[] }>(response)
    return { entries: body.entries, trash: body.trash ?? [] }
  }

  async gallerySetTags(id: string, tags: string[]): Promise<{ entries: HistoryEntry[]; trash: HistoryEntry[] }> {
    const response = await fetch(GALLERY_API.tags, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, tags }) })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[]; trash?: HistoryEntry[] }>(response)
    return { entries: body.entries, trash: body.trash ?? [] }
  }

  async canvasList(): Promise<CanvasSummary[]> {
    const response = await fetch(CANVAS_API.list, { method: 'POST' })
    return (await readEnvelope<{ ok: true; projects: CanvasSummary[] }>(response)).projects
  }

  async canvasCreate(title?: string): Promise<CanvasDocument> {
    const response = await fetch(CANVAS_API.create, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title }) })
    return (await readEnvelope<{ ok: true; document: CanvasDocument }>(response)).document
  }

  async canvasRead(id: string): Promise<CanvasDocument> {
    const response = await fetch(CANVAS_API.read, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; document: CanvasDocument }>(response)).document
  }

  async canvasSave(document: CanvasDocument, expectedRevision: number): Promise<CanvasDocument> {
    const response = await fetch(CANVAS_API.save, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ document, expectedRevision }) })
    return (await readEnvelope<{ ok: true; document: CanvasDocument }>(response)).document
  }

  /**
   * Pending Agent changes on one canvas (oldest first), plus how many each
   * canvas in the library is holding.
   *
   * One response for both: the project dropdown needs the second number to mark
   * canvases with work waiting, and the poll that fetches the first already
   * reads the whole directory.
   */
  async canvasProposals(canvasId: string): Promise<{ proposals: CanvasProposal[]; counts: Record<string, number> }> {
    const response = await fetch(CANVAS_API.proposals, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ canvasId }) })
    return await readEnvelope<{ ok: true; proposals: CanvasProposal[]; counts: Record<string, number> }>(response)
  }

  /** Accept one pending change. Fails with a readable code when it went stale. */
  async canvasProposalAccept(canvasId: string, proposalId: string): Promise<CanvasDocument> {
    const response = await fetch(CANVAS_API.proposalAccept, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ canvasId, proposalId }) })
    return (await readEnvelope<{ ok: true; document: CanvasDocument }>(response)).document
  }

  /** Discard one pending change, or every one when proposalId is omitted. */
  async canvasProposalDiscard(canvasId: string, proposalId?: string): Promise<number> {
    const response = await fetch(CANVAS_API.proposalDiscard, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ canvasId, proposalId }) })
    return (await readEnvelope<{ ok: true; discarded: number }>(response)).discarded
  }

  async canvasRemove(id: string): Promise<CanvasSummary[]> {
    const response = await fetch(CANVAS_API.remove, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; projects: CanvasSummary[] }>(response)).projects
  }

  async canvasFavorite(id: string, favorite: boolean): Promise<CanvasSummary[]> {
    const response = await fetch(CANVAS_API.favorite, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, favorite }) })
    return (await readEnvelope<{ ok: true; projects: CanvasSummary[] }>(response)).projects
  }

  async canvasUpload(dataUrl: string, width: number, height: number, meta: { origin?: string; originId?: string; entryId?: string; imageIndex?: number } = {}): Promise<CanvasAssetRef> {
    const response = await fetch(CANVAS_API.assetUpload, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dataUrl, width, height, ...meta }) })
    return (await readEnvelope<{ ok: true; asset: CanvasAssetRef }>(response)).asset
  }

  async canvasImport(source: 'history' | 'gallery', entryId: string, imageIndex: number, width: number, height: number): Promise<CanvasAssetRef> {
    const response = await fetch(CANVAS_API.assetImport, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source, entryId, imageIndex, width, height }) })
    return (await readEnvelope<{ ok: true; asset: CanvasAssetRef }>(response)).asset
  }

  /**
   * 导演台导出视频：上传一帧。
   *
   * 逐帧 POST 而不是攒成一个大 body：5 秒 30fps 是 150 帧、每帧 1–3MB，
   * 攒起来是一个几百 MB 的请求，浏览器与宿主都会在中途放弃。逐帧传，任何
   * 一帧失败都能立刻定位到「第几帧」。
   *
   * 宿主可能在最后一帧的响应里直接带上编码结果（见 `StageEncodeResult`）；
   * 不带就由调用方再调一次 `stageEncode`。这条分支留在返回类型上
   * （`Partial<StageEncodeResult>`），而不是让两边各自猜。
   */
  async stageFrame(payload: StageFrameUpload): Promise<{ ok: true } & Partial<StageEncodeResult>> {
    const response = await fetch(CANVAS_API.stageFrame, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    return await readEnvelope<{ ok: true } & Partial<StageEncodeResult>>(response)
  }

  /** 取一次导出会话编好的 mp4。 */
  async stageEncode(sessionId: string): Promise<StageEncodeResult> {
    const response = await fetch(CANVAS_API.stageEncode, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId }) })
    return await readEnvelope<{ ok: true } & StageEncodeResult>(response)
  }

  /** Ask the host's chat model to decompose one image into editable layers. */
  async canvasLayers(image: string): Promise<CanvasLayerPlan> {
    const response = await fetch(CANVAS_API.layers, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ image }) })
    return (await readEnvelope<{ ok: true; plan: CanvasLayerPlan }>(response)).plan
  }

  /**
   * Upload one arbitrary file for a canvas file node. The File object travels
   * as the raw request body (no base64 inflation) with its name in the query
   * and its type in the content-type header.
   */
  async canvasFileUpload(file: File): Promise<CanvasAssetRef> {
    const response = await fetch(`${CANVAS_API.fileUpload}?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      headers: { 'content-type': file.type === '' ? 'application/octet-stream' : file.type },
      body: file,
    })
    return (await readEnvelope<{ ok: true; asset: CanvasAssetRef }>(response)).asset
  }

  /**
   * Ask the host for one canvas file node's readable content. Media types come
   * back as an inline URL; text, spreadsheets, office documents and archives
   * come back decoded and bounded.
   */
  async canvasFilePreview(asset: { assetId: string; name?: string; mime?: string }): Promise<CanvasFilePreview> {
    const response = await fetch(CANVAS_API.filePreview, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(asset),
    })
    return (await readEnvelope<{ ok: true; preview: CanvasFilePreview }>(response)).preview
  }

  /**
   * 读用户工作区里的一集 oh-story 短剧。
   *
   * `root` 由调用方从宿主自己的会话列表里取（`SessionSummary.cwd`），不在这里
   * 猜：一个猜错的工作区会让铺板读错项目，而用户看到的只是一块内容不对的板子。
   */
  async dramaProject(root: string, projectPath?: string): Promise<DramaProjectRead> {
    const response = await fetch(CANVAS_API.dramaProject, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root, ...projectPath === undefined || projectPath === '' ? {} : { projectPath } }),
    })
    return (await readEnvelope<{ ok: true; project: DramaProjectRead }>(response)).project
  }

  /**
   * 把项目里的一张参考图读成 data URL。
   *
   * 只读字节，不入库：宽高要把图解码之后才知道，而那一步在浏览器里（它
   * 本来就要把这张图显示在节点上）。量完尺寸再走 `canvasUpload` 入库。
   */
  async dramaImage(root: string, path: string): Promise<{ dataUrl: string, name: string, bytes: number }> {
    const response = await fetch(CANVAS_API.dramaImage, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root, path }),
    })
    return await readEnvelope<{ ok: true, dataUrl: string, name: string, bytes: number }>(response)
  }

  /**
   * 把一个产出文件写回 `剧集/<EP>/制作成果/`。
   *
   * 失败也走 `readEnvelope`：宿主那一侧把每种失败都写成 `{ ok: false, code,
   * message }`，所以这里抛出来的错误已经带着能直接显示的话与一个可分辨的
   * code（`drama-write-exists` 是「已经有了」，不是「写坏了」）。
   */
  async dramaWriteFile(input: {
    root: string
    projectPath: string
    path: string
    dataUrl: string
    overwrite?: boolean
  }): Promise<{ relativePath: string, bytes: number, overwrote: boolean, backup?: string }> {
    const response = await fetch(CANVAS_API.dramaWriteFile, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        root: input.root,
        projectPath: input.projectPath,
        path: input.path,
        dataUrl: input.dataUrl,
        ...input.overwrite === true ? { overwrite: true } : {},
      }),
    })
    const envelope = await readEnvelope<{ ok: true, file: { relativePath: string, bytes: number, overwrote: boolean, backup?: string } }>(response)
    return envelope.file
  }

  /**
   * 把改好的《分镜.md》写回去。
   *
   * `expected` 传调用方读到的原文；文件在回写过程中被改过时宿主会拒绝写，
   * 而不是用旧内容算出来的改写把新内容盖掉。
   */
  async dramaWriteDocument(input: {
    root: string
    projectPath: string
    text: string
    expected?: string
  }): Promise<{ relativePath: string, bytes: number, backup: string, changed: boolean }> {
    const response = await fetch(CANVAS_API.dramaWriteDocument, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        root: input.root,
        projectPath: input.projectPath,
        text: input.text,
        ...input.expected === undefined ? {} : { expected: input.expected },
      }),
    })
    const envelope = await readEnvelope<{ ok: true, document: { relativePath: string, bytes: number, backup: string, changed: boolean } }>(response)
    return envelope.document
  }

  /**
   * Ask the host to package one canvas into a self-contained bundle: the
   * document plus the bytes of every asset it references. Clips are referenced
   * rather than copied (they can be tens of megabytes each), so a bundle whose
   * `unresolved` is non-empty imports with those nodes pointing at nothing —
   * the UI has to say so instead of dropping them silently.
   *
   * The response is a plain object ready to be `JSON.stringify`d into a file;
   * nothing here touches the disk, because the browser owns that step.
   */
  async canvasBundleExport(id: string): Promise<CanvasBundle> {
    const response = await fetch(CANVAS_BUNDLE_API.export, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; bundle: CanvasBundle }>(response)).bundle
  }

  /**
   * Import a bundle as a NEW canvas. Never overwrites: the host assigns a fresh
   * id whatever the bundle's own document says, so the person who exported it
   * cannot clobber the original by importing it back.
   *
   * `unresolved` is returned rather than thrown — a bundle that lost its clips
   * still imports, and the caller is expected to report which ones are gone.
   */
  async canvasBundleImport(bundle: unknown): Promise<{ document: CanvasDocument; unresolved: CanvasBundleUnresolved[] }> {
    const response = await fetch(CANVAS_BUNDLE_API.import, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bundle }),
    })
    return await readEnvelope<{ ok: true; document: CanvasDocument; unresolved: CanvasBundleUnresolved[] }>(response)
  }

  /** Read the skill catalog offered to canvas nodes. */
  async canvasSkillsList(): Promise<CanvasSkillCatalog> {
    const response = await fetch(CANVAS_SKILL_API.list, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ language: activeImageGenLanguage() }),
    })
    const body = await readEnvelope<{ ok: true } & CanvasSkillCatalog>(response)
    return {
      skills: body.skills,
      agentAvailable: body.agentAvailable,
      registryAvailable: body.registryAvailable,
      installed: body.installed ?? [],
      ...body.reason === undefined ? {} : { reason: body.reason },
    }
  }

  /** Inspect the local skill library (`~/.dsh/skills`). */
  async canvasSkillLibrary(): Promise<CanvasSkillLibrary> {
    const response = await fetch(CANVAS_SKILL_API.library, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ language: activeImageGenLanguage() }),
    })
    return (await readEnvelope<{ ok: true; library: CanvasSkillLibrary }>(response)).library
  }

  /** Install skills from URLs and/or an archive asset uploaded to the canvas. */
  async canvasSkillInstall(request: CanvasSkillInstallRequest): Promise<CanvasSkillInstallResult> {
    const response = await fetch(CANVAS_SKILL_API.install, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, language: activeImageGenLanguage() }),
    })
    return await readEnvelope<CanvasSkillInstallResult>(response)
  }

  /** Remove one installed skill. */
  async canvasSkillRemove(name: string): Promise<CanvasSkillRemoveResult> {
    const response = await fetch(CANVAS_SKILL_API.remove, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, language: activeImageGenLanguage() }),
    })
    return await readEnvelope<CanvasSkillRemoveResult>(response)
  }

  /** Save the values one skill's own declaration asked for. */
  async canvasSkillConfigSave(request: CanvasSkillConfigSaveRequest): Promise<CanvasSkillConfigSaveResult> {
    const response = await fetch(CANVAS_SKILL_API.configSave, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, language: activeImageGenLanguage() }),
    })
    return await readEnvelope<CanvasSkillConfigSaveResult>(response)
  }

  /** Run a skill declaration's `apply` steps (its CLI or a config file). */
  async canvasSkillConfigApply(request: CanvasSkillConfigApplyRequest): Promise<CanvasSkillConfigApplyResult> {
    const response = await fetch(CANVAS_SKILL_API.configApply, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, language: activeImageGenLanguage() }),
    })
    return await readEnvelope<CanvasSkillConfigApplyResult>(response)
  }

  /** Queue one skill run; the task is polled through {@link canvasSkillTask}. */
  async canvasSkillRun(request: CanvasSkillRunRequest): Promise<CanvasSkillTask> {
    const response = await fetch(CANVAS_SKILL_API.run, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, language: activeImageGenLanguage() }),
    })
    return (await readEnvelope<{ ok: true; task: CanvasSkillTask }>(response)).task
  }

  /** One skill-run snapshot. */
  async canvasSkillTask(taskId: string): Promise<CanvasSkillTask> {
    const response = await fetch(CANVAS_SKILL_API.task, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId, language: activeImageGenLanguage() }),
    })
    return (await readEnvelope<{ ok: true; task: CanvasSkillTask }>(response)).task
  }

  /** Unfinished skill runs of one canvas (rebuilds run cards after a reload). */
  async canvasSkillTasks(canvasId: string): Promise<CanvasSkillTask[]> {
    const response = await fetch(CANVAS_SKILL_API.task, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ canvasId, language: activeImageGenLanguage() }),
    })
    return (await readEnvelope<{ ok: true; tasks: CanvasSkillTask[] }>(response)).tasks
  }

  /** Ask the host to cancel a queued or running skill run. */
  async canvasSkillCancel(taskId: string): Promise<boolean> {
    const response = await fetch(CANVAS_SKILL_API.cancel, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId, language: activeImageGenLanguage() }),
    })
    return (await readEnvelope<{ ok: true; cancelled: boolean }>(response)).cancelled
  }

  /** Fetch one template source's list (bundled snapshot or refreshed copy). */
  async templatesList(sourceId: string): Promise<TemplateListResult> {
    const response = await fetch(TEMPLATES_API.list, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: sourceId }) })
    const body = await readEnvelope<TemplateListResult & { ok: true }>(response)
    return {
      sourceId: body.sourceId,
      cases: body.cases,
      total: body.total,
      origin: body.origin,
      repository: body.repository,
      fetchedAt: body.fetchedAt,
    }
  }

  /** Re-download one template source's list from its upstream mirror (host-side). */
  async templatesRefresh(sourceId: string): Promise<TemplateRefreshResult> {
    const response = await fetch(TEMPLATES_API.refresh, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: sourceId }) })
    const body = await readEnvelope<TemplateRefreshResult & { ok: true }>(response)
    return { sourceId: body.sourceId, total: body.total, fetchedAt: body.fetchedAt }
  }

  /** Draw random cases across every source (studio inspiration wall). */
  async templatesSample(count: number): Promise<TemplateSample[]> {
    const response = await fetch(TEMPLATES_API.sample, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ count }) })
    return (await readEnvelope<{ ok: true; samples: TemplateSample[] }>(response)).samples
  }

  /** List the host-persisted template favorites. */
  async favoritesList(): Promise<TemplateFavorite[]> {
    const response = await fetch(TEMPLATE_FAVORITES_API.list, { method: 'POST' })
    return (await readEnvelope<{ ok: true; favorites: TemplateFavorite[] }>(response)).favorites
  }

  /** Reveal the host data directory (saved images) in the OS file manager. */
  async openDataFolder(): Promise<{ ok: boolean; path?: string; message?: string }> {
    const response = await fetch(DATA_FOLDER_API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) })
    return await readEnvelope<{ ok: true; path: string }>(response)
  }

  /** Star one template (the host keeps a full case snapshot). */
  async favoritesAdd(sourceId: string, item: TemplateCase): Promise<TemplateFavorite[]> {
    const response = await fetch(TEMPLATE_FAVORITES_API.add, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: sourceId, case: item }),
    })
    return (await readEnvelope<{ ok: true; favorites: TemplateFavorite[] }>(response)).favorites
  }

  /** Unstar one template by its favorites key. */
  async favoritesRemove(key: string): Promise<TemplateFavorite[]> {
    const response = await fetch(TEMPLATE_FAVORITES_API.remove, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key }),
    })
    return (await readEnvelope<{ ok: true; favorites: TemplateFavorite[] }>(response)).favorites
  }
}
