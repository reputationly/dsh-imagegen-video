/**
 * Internal music routing catalog.
 *
 * The browser never picks `music2` / `ace-step` / `minimax-music3` / `ace-music-flash`; it picks a
 * play mode and tier. This module is the one place that translates user intent
 * into an engine, price estimate and provider-shaped metadata, so the routing
 * rules stay testable instead of being scattered through the panel and routes.
 */

import type { MusicGenerateRequest, MusicTier } from './protocol.ts'

/** Upstream music engines currently reachable through the gateway. */
export type MusicEngineId = 'music2' | 'ace-step' | 'minimax-music3' | 'ace-music-flash'

export interface MusicRouteDecision {
  model: MusicEngineId
  tier: MusicTier
  /** Estimated yuan cost for THIS route. Never silently upgraded after submit. */
  priceCny: number
  /** Short user-facing reason for the route, without exposing implementation detail. */
  reason: string
  /** Whether the route can honour exact duration/BPM/key controls. */
  precise: boolean
}

/** Fixed price sheet verified against the TEST222 gateway deployment. */
export const MUSIC_PRICE_CNY: Record<MusicEngineId, number> = {
  music2: 0.12,
  'ace-step': 0.8,
  'minimax-music3': 3,
  'ace-music-flash': 0.3,
}

/** YuE2's lyric budget, in CJK-equivalent units. */
export const MUSIC2_LYRIC_UNITS_MAX = 600

/** YuE2 refuses ABC payloads above this engine-side hard limit. */
export const YUE2_ABC_MAX_CHARS = 16000

/** Match the gateway playground reference-audio ceiling. */
export const COVER_REFERENCE_MAX_BYTES = 20 * 1024 * 1024

/** Count lyrics the way the YuE2 gateway does: CJK characters cost one, ASCII words cost one. */
export function lyricUnits(text: string): number {
  const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length
  const words = (text.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, ' ').match(/[A-Za-z0-9]+/g) ?? []).length
  return cjk + words
}

/** True when the user asked for a control only ACE-Step can honour. */
export function wantsPreciseControl(request: MusicGenerateRequest): boolean {
  return (request.durationMode === 'exact' && typeof request.durationSeconds === 'number')
    || typeof request.bpm === 'number'
    || (request.keyScale ?? '').trim() !== ''
}

function vocalLanguageName(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? ''
  if (trimmed === '') return undefined
  const names: Record<string, string> = {
    zh: 'Chinese', chinese: 'Chinese', mandarin: 'Chinese', 'mandarin chinese': 'Chinese', '中文': 'Chinese',
    en: 'English', english: 'English',
    ja: 'Japanese', japanese: 'Japanese', '日本語': 'Japanese',
    ko: 'Korean', korean: 'Korean', '한국어': 'Korean',
    ru: 'Russian', russian: 'Russian', 'Русский': 'Russian',
  }
  const lowered = trimmed.toLowerCase()
  return Object.prototype.hasOwnProperty.call(names, lowered) ? names[lowered] : trimmed
}

function styleWithVocalLanguage(style: string, vocalLanguage: string | undefined): string {
  const language = vocalLanguageName(vocalLanguage)
  if (language === undefined) return style
  return `Vocal language: ${language}.${style === '' ? '' : ` ${style}`}`
}

/** Choose the single internal engine for one request. No automatic fallback is performed. */
export function routeMusic(request: MusicGenerateRequest): MusicRouteDecision {
  const tier = request.tier ?? 'standard'
  const precise = wantsPreciseControl(request)
  if (request.play === 'song' && tier === 'flash') {
    return { model: 'ace-music-flash', tier, priceCny: MUSIC_PRICE_CNY['ace-music-flash'], reason: '快成曲 · 快速完整的成曲', precise: false }
  }
  if (request.play === 'instrumental' || (request.play === 'song' && request.instrumental === true)) {
    return {
      model: 'ace-step',
      tier,
      priceCny: MUSIC_PRICE_CNY['ace-step'],
      reason: precise ? '纯器乐 · 精确时长 / 节奏控制' : '纯器乐 · 明确无人声',
      precise: true,
    }
  }
  if (request.play === 'cover') {
    if (request.coverMode === 'scored') {
      return { model: 'music2', tier, priceCny: MUSIC_PRICE_CNY.music2, reason: '保留旋律并附回扒出的乐谱', precise: false }
    }
    return { model: 'ace-step', tier, priceCny: MUSIC_PRICE_CNY['ace-step'], reason: '快速换风格 · 保留原曲程度可调', precise: true }
  }
  if (request.play === 'score') {
    return { model: 'music2', tier, priceCny: MUSIC_PRICE_CNY.music2, reason: '可编辑乐谱', precise: false }
  }
  if (request.play === 'video-bgm') {
    return { model: 'ace-step', tier, priceCny: MUSIC_PRICE_CNY['ace-step'], reason: '与视频时长对齐', precise: true }
  }
  if (tier === 'master') {
    return { model: 'minimax-music3', tier, priceCny: MUSIC_PRICE_CNY['minimax-music3'], reason: '成曲档 · 更长更完整', precise: false }
  }
  if (precise) {
    return { model: 'ace-step', tier, priceCny: MUSIC_PRICE_CNY['ace-step'], reason: '使用精确时长 / BPM / 调性控制', precise: true }
  }
  return { model: 'music2', tier, priceCny: MUSIC_PRICE_CNY.music2, reason: '标准档 · 快速出歌并附乐谱', precise: false }
}

function isMusicEngineId(value: string | undefined): value is MusicEngineId {
  return value === 'music2' || value === 'ace-step' || value === 'minimax-music3' || value === 'ace-music-flash'
}

/**
 * Decision for a host-side execution. Browser submits never carry `upstream`
 * (the route parser strips it), but restored and explicitly retried host tasks
 * may: a paid render must resume the engine it was submitted to, and a user-
 * confirmed fallback must not be silently re-routed back to the engine that
 * just failed.
 */
export function executionMusicDecision(request: MusicGenerateRequest): MusicRouteDecision {
  if (isMusicEngineId(request.upstream)) {
    const model = request.upstream
    return {
      model,
      tier: request.tier ?? 'standard',
      priceCny: MUSIC_PRICE_CNY[model],
      reason: '续用已确认方案',
      precise: model === 'ace-step',
    }
  }
  return routeMusic(request)
}

/**
 * Build the explicit fallback used only when the user clicks “try the backup
 * plan”. It is never applied automatically. Precision controls that the cheaper
 * fallback cannot honour are removed rather than silently ignored.
 */
export function alternateMusicRequest(request: MusicGenerateRequest): MusicGenerateRequest | undefined {
  if (request.play !== 'song' && request.play !== 'instrumental') return undefined
  if (request.play === 'instrumental' || (request.play === 'song' && request.instrumental === true)) return undefined
  const current = isMusicEngineId(request.upstream) ? request.upstream : routeMusic(request).model
  const base: MusicGenerateRequest = { ...request }
  delete base.resume
  delete base.upstream
  delete base.priceCny
  if (current === 'music2') return { ...base, upstream: 'ace-step', priceCny: MUSIC_PRICE_CNY['ace-step'] }
  const lowered: MusicGenerateRequest = { ...base, tier: 'standard', upstream: 'music2', priceCny: MUSIC_PRICE_CNY.music2 }
  if (current === 'ace-step' || current === 'minimax-music3' || current === 'ace-music-flash') {
    delete lowered.durationSeconds
    delete lowered.durationMode
    delete lowered.bpm
    delete lowered.keyScale
    return lowered
  }
  return undefined
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value)
}

function dataUrlBytes(value: string): number | undefined {
  const match = /^data:audio\/[a-z0-9.+-]+;base64,(.+)$/i.exec(value)
  if (!match) return undefined
  const base64 = match[1].replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 === 1) return -1
  return Math.floor(base64.length * 3 / 4) - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0)
}

/** Validation that belongs to intent/routing rather than wire-shape parsing. */
export function validateMusicIntent(request: MusicGenerateRequest): string | undefined {
  const decision = executionMusicDecision(request)
  const play = request.play ?? 'song'
  const lyrics = request.lyrics?.trim() ?? ''
  if (play === 'video-bgm') {
    // Structure only: the video's real duration, codec and tool availability are
    // checked by the host's preflight (see `clip-bgm.ts`), which needs ffprobe
    // and therefore must not live in this pure function.
    const target = request.targetVideo
    if (target === undefined || target.url.trim() === '') return '请先在画布上选择一个视频节点，再从它的「配乐」进入'
    if (lyrics !== '') return '给视频配乐只需要氛围与乐器描述：请清空歌词'
    if ((request.abc ?? '').trim() !== '') return '给视频配乐不支持 ABC 乐谱'
    if ((request.referenceAudio ?? '').trim() !== '') return '给视频配乐不使用参考音频'
    return undefined
  }
  if (play !== 'song' && play !== 'instrumental' && play !== 'cover' && play !== 'score') return '未知音乐玩法'
  if ((request.resume?.taskId ?? '').trim() !== '') return undefined

  const reference = request.referenceAudio?.trim() ?? ''
  if (play !== 'cover' && reference !== '') return '只有改编玩法可以携带参考音频'
  if (play !== 'score' && (request.abc ?? '').trim() !== '') return '只有改谱重唱可以携带 ABC 乐谱'

  const resuming = (request.resume?.taskId ?? '').trim() !== ''
  if (play === 'cover') {
    if (!resuming && reference === '') return '请先上传或选择一首参考音频'
    if (!isHttpUrl(reference)) {
      const bytes = dataUrlBytes(reference)
      if (bytes === undefined || bytes < 0) return '参考音频格式不正确：请上传常见音频文件，或从历史作品中选择'
      if (bytes === 0) return '参考音频为空'
      if (bytes > COVER_REFERENCE_MAX_BYTES) return '参考音频超过 20MB：请截取片段后再改编'
    }
    if (request.coverStrength !== undefined && (!Number.isFinite(request.coverStrength) || request.coverStrength < 0 || request.coverStrength > 1)) {
      return '保留原曲程度需要在 0 到 1 之间'
    }
    if (decision.model === 'music2' && wantsPreciseControl(request)) {
      return '带谱改编不支持精确时长 / BPM / 调性控制：请改用快速改编，或清空这些参数'
    }
  }

  if (play === 'score') {
    const abc = request.abc?.trim() ?? ''
    if (!resuming && abc === '') return '请先载入或粘贴一份 ABC 乐谱'
    if (abc.length > YUE2_ABC_MAX_CHARS) return `ABC 乐谱超过 ${YUE2_ABC_MAX_CHARS} 字符上限，请删减后再重渲染`
    if (!/^X\s*:/m.test(abc) || !/^K\s*:/m.test(abc)) return 'ABC 乐谱至少需要包含 X: 与 K: 头部'
    if (wantsPreciseControl(request)) return '改谱重唱不支持精确时长 / BPM / 调性参数：请直接修改 ABC 谱面'
  }

  if (!resuming && decision.model === 'minimax-music3' && lyrics === '') return '成曲档必须有歌词：请先填写歌词，或使用“帮我写词”生成后确认'
  if (decision.model === 'minimax-music3' && request.instrumental === true) return '成曲档当前不支持纯器乐，请改用标准档'
  if (request.instrumental === true && lyrics !== '') return '纯器乐不能同时携带歌词：请清空歌词，或取消“纯器乐”'
  if (decision.model === 'minimax-music3' && (typeof request.bpm === 'number' || (request.keyScale ?? '').trim() !== '' || (request.vocalLanguage ?? '').trim() !== '')) {
    return '成曲档不支持 BPM / 调性 / 演唱语言控制：请改用标准档的精控方案，或清空这些参数'
  }
  if (decision.model === 'minimax-music3' && request.durationMode === 'exact') return '成曲档不能保证精确时长：请改用标准档的精控方案，或把时长作为目标长度'
  if (decision.model === 'ace-music-flash') {
    if (request.prompt.trim().length > 2000) return '快成曲的风格描述不能超过 2000 字符，请精简后再试'
    if (lyrics.length > 5000) return '快成曲的歌词不能超过 5000 字符，请精简后再试'
    if (request.bpm !== undefined || (request.keyScale ?? '').trim() !== '' || (request.vocalLanguage ?? '').trim() !== '') {
      return '快成曲不支持 BPM / 调性 / 演唱语言控制：请改用标准档，或清空这些参数'
    }
    if (request.durationMode === 'exact') return '快成曲不能保证精确时长：请把时长作为目标长度，或改用标准档的精控方案'
    if (request.durationSeconds !== undefined && request.durationSeconds < 30) return '快成曲的目标时长需要在 30 到 300 秒之间'
  }
  if (decision.model === 'music2' && lyricUnits(lyrics) > MUSIC2_LYRIC_UNITS_MAX) {
    return `歌词超出当前引擎上限（约 ${MUSIC2_LYRIC_UNITS_MAX} 个中文等效单位），请压缩或拆分`
  }
  if (request.durationSeconds !== undefined && (!Number.isFinite(request.durationSeconds) || request.durationSeconds < 5 || request.durationSeconds > 300)) {
    return '目标时长需要在 5 到 300 秒之间'
  }
  if (request.bpm !== undefined && (!Number.isFinite(request.bpm) || request.bpm < 30 || request.bpm > 300)) return 'BPM 需要在 30 到 300 之间'
  return undefined
}

/** Build the provider-specific task body. This is where the four inverted contracts are isolated. */
export function musicTaskBody(request: MusicGenerateRequest, decision: MusicRouteDecision): Record<string, unknown> {
  const lyrics = request.lyrics?.trim() ?? ''
  const style = request.prompt.trim()
  const seed = request.seed
  if (decision.model === 'ace-music-flash') {
    const instrumental = request.play === 'instrumental' || request.instrumental === true || lyrics === ''
    return {
      model: decision.model,
      prompt: instrumental ? '[Instrumental]' : lyrics,
      metadata: {
        task_type: 't2m',
        instructions: style,
        ...instrumental ? { is_instrumental: true } : {},
        ...typeof request.durationSeconds === 'number' ? { audio_duration: request.durationSeconds } : {},
        ...seed === undefined ? {} : { seed },
      },
    }
  }
  if (decision.model === 'minimax-music3') {
    return {
      model: decision.model,
      prompt: lyrics,
      metadata: {
        task_type: 't2m',
        instructions: style,
        ...typeof request.durationSeconds === 'number' ? { max_new_tokens: Math.max(250, Math.min(3750, Math.round(request.durationSeconds * 25))) } : {},
        ...seed === undefined ? {} : { seed },
      },
    }
  }
  if (decision.model === 'ace-step') {
    const cover = request.play === 'cover'
    return {
      model: decision.model,
      prompt: style,
      metadata: {
        task_type: cover ? 'cover' : 't2m',
        ...lyrics === '' ? {} : { lyrics },
        ...request.play === 'instrumental' || (request.play === 'song' && request.instrumental === true) ? { is_instrumental: true } : {},
        // ACE-Step quality/cost contract: thinking improves generation; batch 1
        // avoids paying for a second take the single-file gateway would discard.
        thinking: true,
        batch_size: 1,
        ...typeof request.durationSeconds === 'number' ? { audio_duration: request.durationSeconds } : {},
        ...typeof request.bpm === 'number' ? { bpm: request.bpm } : {},
        ...(request.keyScale ?? '').trim() === '' ? {} : { key_scale: request.keyScale?.trim() },
        ...(request.vocalLanguage ?? '').trim() === '' ? {} : { vocal_language: request.vocalLanguage?.trim() },
        ...cover ? { reference_audio: request.referenceAudio } : {},
        ...cover && typeof request.coverStrength === 'number' ? { audio_cover_strength: request.coverStrength } : {},
        // ACE-Step expects the seed as a string plus an explicit non-random flag;
        // YuE2, by contrast, expects a number. Keeping that difference here is
        // exactly why the UI must not expose an engine-agnostic raw payload.
        ...seed === undefined ? {} : { seed: String(seed), use_random_seed: false },
      },
    }
  }
  const cover = request.play === 'cover'
  const score = request.play === 'score'
  return {
    model: decision.model,
    prompt: styleWithVocalLanguage(style, request.vocalLanguage),
    metadata: {
      task_type: cover ? 'cover' : 't2m',
      ...lyrics === '' ? {} : { lyrics },
      cot: cover ? 'melody' : 'full',
      ...score ? { abc: request.abc?.trim() } : {},
      ...cover ? { reference_audio: request.referenceAudio } : {},
      ...seed === undefined ? {} : { seed },
    },
  }
}

/** Format a yuan amount without forcing trailing zeroes. */
export function formatPriceCny(value: number | undefined): string {
  if (value === undefined) return ''
  return `¥${Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}`
}
