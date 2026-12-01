/**
 * Align written lyrics to ASR-recognized tokens of the sung audio.
 *
 * Port of the spike scoring harness: digits normalize to 汉字 and 两 to 二,
 * only CJK/latin characters participate, and an LCS between the written and
 * heard character streams anchors each line at the time of its first matched
 * character. Lines whose characters mostly missed are placed between their
 * neighbouring anchors proportional to their character counts — sung lines
 * the recognizer dropped still get a plausible slot — and starts never move
 * backwards. Below 40% overall match the song is declared unalignable: the
 * recognition belongs to different words and any timing would be fiction.
 */

export interface AlignToken {
  readonly t: number
  readonly token: string
}

export interface AlignSegment {
  readonly tokens: readonly AlignToken[]
}

export interface AlignedLine {
  readonly index: number
  readonly start: number
  readonly matched: boolean
}

export interface LyricAlignment {
  readonly matchedRatio: number
  readonly lines: readonly AlignedLine[]
}

const DIGITS: Record<string, string> = { '0': '零', '1': '一', '2': '二', '3': '三', '4': '四', '5': '五', '6': '六', '7': '七', '8': '八', '9': '九' }

function normalizeChar(c: string): string {
  return (DIGITS[c] ?? (c === '两' ? '二' : c)).toLowerCase()
}

function isLyricChar(c: string): boolean {
  return /[\p{L}\p{N}]/u.test(c)
}

/** Lyric text lines in order, section tags excluded — the same rows the panel renders. */
export function lyricTextLines(lyrics: string): string[] {
  return lyrics.split('\n').map(line => line.trim()).filter(line => line !== '' && !/^\[.*\]$/.test(line))
}

/**
 * Align every lyric line to the heard tokens.
 * @param lyrics - raw structured lyrics with [Section] tags.
 * @param segments - recognized segments carrying absolute-time tokens.
 * @returns per-line starts, or no usable lines when recognition matched too little.
 */
export function alignLyrics(lyrics: string, segments: readonly AlignSegment[]): LyricAlignment {
  const heard: { c: string; t: number }[] = []
  for (const segment of segments) {
    for (const token of segment.tokens) {
      for (const c of [...token.token]) if (isLyricChar(c)) heard.push({ c: normalizeChar(c), t: token.t })
    }
  }
  const lines = lyricTextLines(lyrics)
  const written: { c: string; line: number }[] = []
  lines.forEach((line, index) => {
    for (const c of [...line]) if (isLyricChar(c)) written.push({ c: normalizeChar(c), line: index })
  })
  const n = written.length, m = heard.length
  if (n === 0 || m === 0) return { matchedRatio: 0, lines: [] }
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = written[i].c === heard[j].c ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const match: (number | null)[] = new Array(n).fill(null)
  let matchedTotal = 0
  for (let i = 0, j = 0; i < n && j < m;) {
    if (written[i].c === heard[j].c) { match[i] = heard[j].t; matchedTotal++; i++; j++ } else if (dp[i + 1][j] >= dp[i][j + 1]) i++
    else j++
  }
  const matchedRatio = matchedTotal / n
  if (matchedRatio < 0.4) return { matchedRatio, lines: [] }

  // Anchors: lines at least half matched pin the time of their first hit.
  const anchored = lines.map((line, index) => {
    const positions = written.map((w, k) => [w, k] as const).filter(([w]) => w.line === index)
    const hits = positions.filter(([, k]) => match[k] !== null)
    const ratio = positions.length === 0 ? 0 : hits.length / positions.length
    return { index, ratio, start: hits.length > 0 ? match[hits[0][1]]! : null, chars: Math.max(1, positions.length) }
  })

  const starts: (number | null)[] = anchored.map(row => row.ratio >= 0.5 ? row.start : null)
  // Interpolate unanchored lines between the neighbouring anchors, sharing the
  // span by character count; before the first and after the last anchor lines
  // continue at the neighbours' pace, clamped into the song.
  const anchorIndexes = anchored.filter((row, index) => starts[index] !== null).map(row => row.index)
  if (anchorIndexes.length === 0) return { matchedRatio, lines: [] }
  for (let index = 0; index < lines.length; index++) {
    if (starts[index] !== null) continue
    const before = [...anchorIndexes].reverse().find(i => i < index)
    const after = anchorIndexes.find(i => i > index)
    if (before !== undefined && after !== undefined) {
      const span = starts[after]! - starts[before]!
      const charsBetween = anchored.slice(before, after + 1).reduce((sum, row) => sum + row.chars, 0)
      const charsBefore = anchored.slice(before, index + 1).reduce((sum, row) => sum + row.chars, 0)
      starts[index] = starts[before]! + span * (charsBefore / Math.max(1, charsBetween))
    } else if (before !== undefined) {
      const step = perLineStep(anchored, starts, before)
      starts[index] = starts[before]! + step * (index - before)
    } else if (after !== undefined) {
      const step = perLineStep(anchored, starts, after)
      starts[index] = Math.max(0, starts[after]! - step * (after - index))
    }
  }
  let previous = 0
  const result: AlignedLine[] = lines.map((line, index) => {
    const start = Math.max(previous, starts[index] ?? previous)
    previous = start
    return { index, start, matched: starts[index] !== null && anchored[index].ratio >= 0.5 }
  })
  return { matchedRatio, lines: result }
}

/** Average seconds per line around one anchor, from its nearest anchored neighbour. */
function perLineStep(anchored: readonly { ratio: number }[], starts: readonly (number | null)[], anchor: number): number {
  for (let distance = 1; distance < anchored.length; distance++) {
    for (const other of [anchor - distance, anchor + distance]) {
      if (other >= 0 && other < anchored.length && other !== anchor && starts[other] !== null && anchored[other].ratio >= 0.5) {
        return Math.max(0.5, Math.abs(starts[other]! - starts[anchor]!) / distance)
      }
    }
  }
  return 3
}
