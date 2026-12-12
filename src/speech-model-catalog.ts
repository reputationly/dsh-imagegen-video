/**
 * Internal speech model catalog.
 *
 * Pure routing/capability facts for the two offline TTS models behind the
 * MaaS gateway. The browser renders these facts; the host uses the same table
 * to validate and price a submission, so a capability cannot be advertised in
 * one place and enforced differently in another.
 */

import type { SpeechFamily, SpeechModel, SpeechModelInfo } from './protocol.ts'

/**
 * Per-request price sheet in CNY, verified against the production MaaS pricing
 * endpoint on 2026-12-12: tts2 ¥0.15/request, tts3 ¥0.30/request.
 */
export const SPEECH_PRICE_CNY: Record<SpeechModel, number> = {
  tts2: 0.15,
  tts3: 0.3,
}

export interface SpeechFamilyCapabilities {
  design: boolean
  clone: boolean
  direction: boolean
  events: boolean
  multiSpeaker: boolean
  maxChars: number
  sampleRate: number
}

export const SPEECH_FAMILIES: Record<SpeechFamily, SpeechFamilyCapabilities> = {
  breeze: {
    design: true,
    clone: true,
    direction: true,
    events: true,
    multiSpeaker: false,
    maxChars: 300,
    sampleRate: 24_000,
  },
  drama: {
    design: false,
    clone: true,
    direction: true,
    events: true,
    multiSpeaker: true,
    maxChars: 60,
    sampleRate: 44_100,
  },
}

export const SPEECH_MODEL_FAMILY: Record<SpeechModel, SpeechFamily> = {
  tts2: 'breeze',
  tts3: 'drama',
}

/** Infer a family for catalog entries beyond the two canonical ids. */
export function speechFamilyOfModel(id: string): SpeechFamily | undefined {
  if (id === 'tts2') return 'breeze'
  if (id === 'tts3') return 'drama'
  const lower = id.toLowerCase()
  if (lower.includes('breeze')) return 'breeze'
  if (lower.includes('drama')) return 'drama'
  return undefined
}

/** Canonical model id for a family. Unknown family-specific aliases are not accepted for submit. */
export function speechModelOfFamily(family: SpeechFamily): SpeechModel {
  return family === 'breeze' ? 'tts2' : 'tts3'
}

/** Structural row from a gateway capability catalog. */
export interface SpeechCatalogEntry {
  model: string
  operation?: string
}

/**
 * Union the explicit speech capability catalog with `/v1/models`.
 *
 * The production catalog currently has no speech rows while `/v1/models` does;
 * treating either source as sufficient keeps the panel correct on both the
 * current gateway and a future one that publishes `generate_speech` properly.
 */
export function speechAvailability(entries: readonly SpeechCatalogEntry[], modelIds: readonly string[]): Record<SpeechModel, boolean> {
  const ids = new Set(modelIds.map(id => id.trim()).filter(id => id !== ''))
  const catalog = new Set(entries
    .filter(entry => entry.operation === undefined || entry.operation === 'generate_speech')
    .map(entry => entry.model))
  return {
    tts2: ids.has('tts2') || catalog.has('tts2'),
    tts3: ids.has('tts3') || catalog.has('tts3'),
  }
}

/** Browser/host shared model rows. */
export function speechModelInfos(availability: Record<SpeechModel, boolean>): SpeechModelInfo[] {
  return (['tts2', 'tts3'] as const).map(id => {
    const family = SPEECH_MODEL_FAMILY[id]
    const capabilities = SPEECH_FAMILIES[family]
    return {
      id,
      family,
      label: id === 'tts2' ? 'Breeze TTS 2' : 'Fish Audio Drama 3',
      available: availability[id],
      sampleRate: capabilities.sampleRate,
      maxChars: capabilities.maxChars,
      priceCny: SPEECH_PRICE_CNY[id],
      capabilities: {
        design: capabilities.design,
        clone: capabilities.clone,
        direction: capabilities.direction,
        events: capabilities.events,
        multiSpeaker: capabilities.multiSpeaker,
      },
    }
  })
}

/** Price shown before submit: chunks × candidates × unit price. */
export function estimateSpeechPrice(model: SpeechModel, chunks: number, candidates: number): number {
  const count = Math.max(1, Math.ceil(chunks)) * Math.max(1, Math.ceil(candidates))
  return Number((SPEECH_PRICE_CNY[model] * count).toFixed(2))
}

/** Validate the user-controllable numeric scope before a task enters the queue. */
export function validateSpeechRequestShape(input: { text: string; candidates?: number; sentenceGapMs?: number; paragraphGapMs?: number }): string | undefined {
  if (input.text.trim() === '') return '请先输入要配音的文本'
  const candidates = input.candidates ?? 3
  if (!Number.isInteger(candidates) || candidates < 1 || candidates > 4) return '候选数量必须是 1–4'
  for (const [name, value, max] of [['句间停顿', input.sentenceGapMs, 2000], ['段落停顿', input.paragraphGapMs, 4000]] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > max)) return `${name}必须在 0–${max} 毫秒之间`
  }
  return undefined
}
