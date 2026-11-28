/**
 * Internal music routing catalog.
 *
 * The browser never picks `music2` / `ace-step` / `minimax-music3`; it picks a
 * play mode and tier. This module is the one place that translates user intent
 * into an engine, price estimate and provider-shaped metadata, so the routing
 * rules stay testable instead of being scattered through the panel and routes.
 */

import type { MusicGenerateRequest, MusicTier } from './protocol.ts'

/** Upstream music engines currently reachable through the gateway. */
export type MusicEngineId = 'music2' | 'ace-step' | 'minimax-music3'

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
}

/** YuE2's lyric budget, in CJK-equivalent units. */
export const MUSIC2_LYRIC_UNITS_MAX = 600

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
    || (request.vocalLanguage ?? '').trim() !== ''
}

/** Choose the single internal engine for one request. No automatic fallback is performed. */
export function routeMusic(request: MusicGenerateRequest): MusicRouteDecision {
  const tier = request.tier ?? 'standard'
  const precise = wantsPreciseControl(request)
  if (request.play === 'instrumental') {
    if (precise) return { model: 'ace-step', tier, priceCny: MUSIC_PRICE_CNY['ace-step'], reason: '精确时长 / 节奏控制', precise: true }
    return { model: 'music2', tier, priceCny: MUSIC_PRICE_CNY.music2, reason: '不限时长 · 更省钱', precise: false }
  }
  if (request.play === 'cover') {
    return { model: 'ace-step', tier, priceCny: MUSIC_PRICE_CNY['ace-step'], reason: '保留原曲程度可调', precise: true }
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
  return value === 'music2' || value === 'ace-step' || value === 'minimax-music3'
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
  const current = isMusicEngineId(request.upstream) ? request.upstream : routeMusic(request).model
  const base: MusicGenerateRequest = { ...request }
  delete base.resume
  delete base.upstream
  delete base.priceCny
  if (current === 'music2') return { ...base, upstream: 'ace-step', priceCny: MUSIC_PRICE_CNY['ace-step'] }
  const lowered: MusicGenerateRequest = { ...base, tier: 'standard', upstream: 'music2', priceCny: MUSIC_PRICE_CNY.music2 }
  if (current === 'ace-step' || current === 'minimax-music3') {
    delete lowered.durationSeconds
    delete lowered.durationMode
    delete lowered.bpm
    delete lowered.keyScale
    delete lowered.vocalLanguage
    return lowered
  }
  return undefined
}

/** Validation that belongs to intent/routing rather than wire-shape parsing. */
export function validateMusicIntent(request: MusicGenerateRequest): string | undefined {
  const decision = executionMusicDecision(request)
  const lyrics = request.lyrics?.trim() ?? ''
  if ((request.play ?? 'song') !== 'song' && request.play !== 'instrumental') return '该玩法将在后续版本开放，当前请使用写歌'
  if (decision.model === 'minimax-music3' && lyrics === '') return '成曲档必须有歌词：请先填写歌词，或使用“帮我写词”生成后确认'
  if (decision.model === 'minimax-music3' && request.instrumental === true) return '成曲档当前不支持纯器乐，请改用标准档'
  if (request.instrumental === true && lyrics !== '') return '纯器乐不能同时携带歌词：请清空歌词，或取消“纯器乐”'
  if (decision.model === 'minimax-music3' && (typeof request.bpm === 'number' || (request.keyScale ?? '').trim() !== '' || (request.vocalLanguage ?? '').trim() !== '')) {
    return '成曲档不支持 BPM / 调性 / 演唱语言控制：请改用标准档的精控方案，或清空这些参数'
  }
  if (decision.model === 'minimax-music3' && request.durationMode === 'exact') return '成曲档不能保证精确时长：请改用标准档的精控方案，或把时长作为目标长度'
  if (decision.model === 'music2' && lyricUnits(lyrics) > MUSIC2_LYRIC_UNITS_MAX) {
    return `歌词超出当前引擎上限（约 ${MUSIC2_LYRIC_UNITS_MAX} 个中文等效单位），请压缩或拆分`
  }
  if (request.durationSeconds !== undefined && (!Number.isFinite(request.durationSeconds) || request.durationSeconds < 5 || request.durationSeconds > 300)) {
    return '目标时长需要在 5 到 300 秒之间'
  }
  if (request.bpm !== undefined && (!Number.isFinite(request.bpm) || request.bpm < 30 || request.bpm > 300)) return 'BPM 需要在 30 到 300 之间'
  return undefined
}

/** Build the provider-specific task body. This is where the three inverted contracts are isolated. */
export function musicTaskBody(request: MusicGenerateRequest, decision: MusicRouteDecision): Record<string, unknown> {
  const lyrics = request.lyrics?.trim() ?? ''
  const style = request.prompt.trim()
  const seed = request.seed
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
    return {
      model: decision.model,
      prompt: style,
      metadata: {
        task_type: 't2m',
        ...lyrics === '' ? {} : { lyrics },
        is_instrumental: request.instrumental === true || lyrics === '',
        ...typeof request.durationSeconds === 'number' ? { audio_duration: request.durationSeconds } : {},
        ...typeof request.bpm === 'number' ? { bpm: request.bpm } : {},
        ...(request.keyScale ?? '').trim() === '' ? {} : { key_scale: request.keyScale?.trim() },
        ...(request.vocalLanguage ?? '').trim() === '' ? {} : { vocal_language: request.vocalLanguage?.trim() },
        ...seed === undefined ? {} : { seed },
      },
    }
  }
  return {
    model: decision.model,
    prompt: style,
    metadata: {
      task_type: 't2m',
      ...lyrics === '' ? {} : { lyrics },
      cot: 'full',
      ...seed === undefined ? {} : { seed },
    },
  }
}

/** Format a yuan amount without forcing trailing zeroes. */
export function formatPriceCny(value: number | undefined): string {
  if (value === undefined) return ''
  return `¥${Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}`
}
