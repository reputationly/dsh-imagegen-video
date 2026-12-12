/** Pure text handling for the voice workbench: chunking, tags, scripts and SRT. */

import type { SpeechFamily, VoiceDramaLine } from './protocol.ts'
import { SPEECH_FAMILIES } from './speech-model-catalog.ts'

export interface SpeechChunk {
  text: string
  /** True when this chunk ended a blank-line-separated paragraph. */
  paragraphAfter: boolean
  warnings: string[]
}

const SENTENCE_END = /([。！？!?；;…\n])/
const BREEZE_TAGS = new Set(['笑', '咳嗽', '清嗓子', '叹气'])

function chars(text: string): number {
  return [...text].length
}

function splitLongSentence(sentence: string, limit: number): string[] {
  if (chars(sentence) <= limit) return [sentence]
  const parts = sentence.split(/([，、,])/).filter(part => part !== '')
  const out: string[] = []
  let current = ''
  for (const part of parts) {
    if (current !== '' && chars(current + part) > limit) {
      out.push(current)
      current = part
    } else current += part
  }
  if (current !== '') out.push(current)
  // A sentence with no usable comma still has to fit the upstream hard limit.
  return out.flatMap(part => {
    if (chars(part) <= limit) return [part]
    const hard: string[] = []
    let rest = part
    while (chars(rest) > limit) {
      hard.push([...rest].slice(0, limit).join(''))
      rest = [...rest].slice(limit).join('')
    }
    if (rest !== '') hard.push(rest)
    return hard
  })
}

/**
 * Split provider input at sentence boundaries, preserving bracketed tags.
 *
 * Rules deliberately match the gateway facts, not a generic text splitter:
 * sentence ends are Chinese/English terminators and newlines; `[tag]` never
 * splits internally and attaches to the following sentence; Drama chunks stay
 * at or below 60 characters while Breeze uses its hard 300-character ceiling.
 */
export function chunkSpeechText(input: string, family: SpeechFamily): SpeechChunk[] {
  const limit = SPEECH_FAMILIES[family].maxChars
  const paragraphs = input.replace(/\r\n?/g, '\n').split(/\n\s*\n/)
  const chunks: SpeechChunk[] = []
  for (const [paragraphIndex, paragraphRaw] of paragraphs.entries()) {
    const paragraph = paragraphRaw.trim()
    if (paragraph === '') continue
    // Tokenise bracket tags separately so a tag can attach to what follows it.
    const tokens = paragraph.split(/(\[[^\]\n]{1,80}\])/g).filter(token => token !== '')
    const sentences: string[] = []
    let pendingTags = ''
    for (const token of tokens) {
      if (/^\[[^\]\n]{1,80}\]$/.test(token)) {
        pendingTags += token
        continue
      }
      const pieces = token.split(SENTENCE_END).filter(piece => piece !== '')
      let sentence = pendingTags
      pendingTags = ''
      for (const piece of pieces) {
        sentence += piece
        if (SENTENCE_END.test(piece) && piece.trim() !== '') {
          if (sentence.trim() !== '') sentences.push(sentence.trim())
          sentence = ''
        }
      }
      if (sentence.trim() !== '') sentences.push(sentence.trim())
    }
    if (pendingTags !== '' && sentences.length > 0) sentences[sentences.length - 1] += pendingTags
    else if (pendingTags !== '') sentences.push(pendingTags)

    let current = ''
    const flush = (): void => {
      if (current.trim() === '') return
      chunks.push({ text: current.trim(), paragraphAfter: false, warnings: [] })
      current = ''
    }
    for (const sentence of sentences) {
      for (const piece of splitLongSentence(sentence, limit)) {
        if (current !== '' && chars(current + piece) > limit) flush()
        current += piece
      }
    }
    flush()
    if (chunks.length > 0 && paragraphIndex < paragraphs.length - 1) chunks[chunks.length - 1].paragraphAfter = true
  }
  return chunks
}

export interface SpeechTagMapping {
  text: string
  warnings: string[]
}

/**
 * Apply the family tag policy. Breeze accepts exactly four Chinese event tags;
 * every other bracket tag is stripped and reported rather than silently sent.
 */
export function mapSpeechTags(input: string, family: SpeechFamily): SpeechTagMapping {
  if (family === 'drama') return { text: input, warnings: [] }
  const stripped: string[] = []
  const text = input.replace(/\[([^\]\n]{1,80})\]/g, (whole, inner: string) => {
    if (BREEZE_TAGS.has(inner)) return whole
    stripped.push(inner)
    return ''
  })
  return {
    text,
    warnings: stripped.length === 0 ? [] : [`tts2 只支持 [笑] [咳嗽] [清嗓子] [叹气]，已移除：${[...new Set(stripped)].map(tag => `[${tag}]`).join(' ')}`],
  }
}

/**
 * Build the exact text/instruction pair sent for one chunk.
 * Breeze carries direction in `instructions`; Drama carries it as a leading tag.
 */
export function shapeSpeechChunk(text: string, family: SpeechFamily, direction?: string): { input: string; instructions?: string; warnings: string[] } {
  const mapped = mapSpeechTags(text, family)
  const cleanDirection = (direction ?? '').trim().replace(/^\[|\]$/g, '')
  if (family === 'breeze') {
    return {
      input: mapped.text,
      ...cleanDirection === '' ? {} : { instructions: cleanDirection },
      warnings: mapped.warnings,
    }
  }
  return {
    input: cleanDirection === '' ? mapped.text : `[${cleanDirection}]${mapped.text}`,
    warnings: mapped.warnings,
  }
}

/** Parse a timestamp such as 00:01:02,500. */
export function parseSrtTimestamp(value: string): number | undefined {
  const match = /^\s*(\d+):(\d{2}):(\d{2})[,.](\d{1,3})\s*$/.exec(value)
  if (match === null) return undefined
  const [, h, m, s, ms] = match
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms.padEnd(3, '0')) / 1000
}

/** Format seconds as an SRT timestamp. */
export function formatSrtTimestamp(seconds: number): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000))
  const ms = totalMs % 1000
  const totalSeconds = Math.floor(totalMs / 1000)
  const s = totalSeconds % 60
  const totalMinutes = Math.floor(totalSeconds / 60)
  const m = totalMinutes % 60
  const h = Math.floor(totalMinutes / 60)
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`
}

let lineCounter = 0
function lineId(): string {
  lineCounter += 1
  return `line-${lineCounter.toString(36)}`
}

/**
 * Parse `角色：台词` script text. Both colon widths are accepted; uncast lines
 * are narration, bracketed prefixes are direction, and blank lines become
 * paragraph gaps on the preceding line.
 */
export function parseVoiceScript(script: string): VoiceDramaLine[] {
  const rows = script.replace(/\r\n?/g, '\n').split('\n')
  const lines: VoiceDramaLine[] = []
  for (const raw of rows) {
    const row = raw.trim()
    if (row === '') {
      if (lines.length > 0) lines[lines.length - 1].paragraphAfter = true
      continue
    }
    const match = /^([^：:\n]{1,24})[：:](.+)$/.exec(row)
    const role = match?.[1]?.trim() || '旁白'
    let text = (match?.[2] ?? row).trim()
    let direction: string | undefined
    const directionMatch = /^\[([^\]]{1,80})\]\s*/.exec(text)
    if (directionMatch !== null) {
      direction = directionMatch[1]
      text = text.slice(directionMatch[0].length).trim()
    }
    if (text === '') continue
    lines.push({ id: lineId(), role, text, ...direction === undefined ? {} : { direction } })
  }
  return lines
}

/** Parse SRT cues into timed drama lines, preserving cue starts. */
export function parseVoiceSrt(srt: string): { lines: VoiceDramaLine[]; warnings: string[] } {
  const blocks = srt.replace(/\r\n?/g, '\n').split(/\n\s*\n/)
  const lines: VoiceDramaLine[] = []
  const warnings: string[] = []
  for (const block of blocks) {
    const rows = block.split('\n').map(row => row.trim()).filter(row => row !== '')
    if (rows.length === 0) continue
    const timingRow = rows[0].includes('-->') ? rows[0] : rows[1]
    const textRows = rows[0].includes('-->') ? rows.slice(1) : rows.slice(2)
    const match = /^(.*?)\s*-->\s*(.*?)(?:\s+.*)?$/.exec(timingRow ?? '')
    const start = match === null ? undefined : parseSrtTimestamp(match[1])
    const end = match === null ? undefined : parseSrtTimestamp(match[2])
    if (start === undefined || end === undefined || textRows.length === 0) continue
    const parsed = parseVoiceScript(textRows.join('\n'))
    const first = parsed[0]
    if (first === undefined) continue
    lines.push({ ...first, start, end })
    if (parsed.length > 1) warnings.push('一个字幕块含多行台词，导出时只保留第一行的时间。')
  }
  return { lines, warnings: [...new Set(warnings)] }
}

/** Compute SRT text from the real rendered timeline. */
export function dramaSrt(lines: Array<{ text: string; role?: string; start: number; end: number }>): string {
  return lines.map((line, index) => [
    String(index + 1),
    `${formatSrtTimestamp(line.start)} --> ${formatSrtTimestamp(line.end)}`,
    `${line.role === undefined || line.role === '旁白' ? '' : `${line.role}：`}${line.text}`,
  ].join('\n')).join('\n\n') + '\n'
}
