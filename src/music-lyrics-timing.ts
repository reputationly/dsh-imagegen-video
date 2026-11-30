/**
 * Lyric timing derived from the score, for the karaoke-style lyrics panel.
 *
 * The music gateway returns no lyric timestamps and there is no ASR in this
 * plugin, so the sync comes from the ABC score the engine wrote: the Vocal
 * voice's phrase onsets are the moments a singer starts a line. It is
 * approximate by design — YuE2 treats tempo as conditioning, not a hard grid —
 * so every derived time is rescaled onto the real audio length when that is
 * known.
 *
 * Pure module: no DOM, no React — node smoke tests import it from the built
 * lib.
 */

export interface LyricLine {
  text: string
  section?: string
  start?: number
}

export interface LyricTimeline {
  lines: LyricLine[]
  timed: boolean
}

/* ------------------------------------------------------------ lyrics */

/** `[Verse 1]` / `[Pre-Chorus]` start sections; everything else non-empty is a lyric line. */
export function parseLyricSections(lyrics: string): { name: string; lines: string[] }[] {
  const sections: { name: string; lines: string[] }[] = []
  let current: { name: string; lines: string[] } | null = null
  for (const raw of lyrics.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const tag = /^\[(.+?)\]$/.exec(line)
    if (tag !== null) {
      current = { name: tag[1], lines: [] }
      sections.push(current)
    } else if (current !== null) {
      current.lines.push(line)
    } else {
      current = { name: '', lines: [line] }
      sections.push(current)
    }
  }
  return sections
}

/** Case/space/number/punctuation-insensitive section identity: `Pre-Chorus` ≡ `pre chorus` ≡ `Verse2`≡`verse`. */
function normalizeSectionName(name: string): string {
  return name.toLowerCase().replace(/[^a-z]/g, '')
}

/* ---------------------------------------------------------- abc parse */

interface AbcNote {
  /** Start in units of the default note length L, on this voice's own clock. */
  at: number
  units: number
  rest: boolean
}

interface AbcSection {
  name: string
  /** Vocal-clock time in units at the moment the section comment appears. */
  startUnits: number
  notes: AbcNote[]
}

function fraction(text: string | undefined): number | undefined {
  if (text === undefined) return undefined
  const found = /^\s*(\d+)\s*\/\s*(\d+)/.exec(text)
  if (found === null) {
    const plain = /^\s*(\d+)\s*$/.exec(text)
    return plain === null ? undefined : Number(plain[1])
  }
  const value = Number(found[1]) / Number(found[2])
  return value > 0 ? value : undefined
}

interface ParsedScore {
  sections: AbcSection[]
  /** Total song length in seconds at the written tempo, across all voices. */
  scoreSeconds: number
  vocalSeconds: number
  /** Phrase onsets per section index, in seconds at the written tempo. */
  phrases: number[][]
  sectionStartSeconds: number[]
  sectionEndSeconds: number[]
}

/**
 * Length of one note token's duration suffix in L-units. ABC shorthand:
 * no digits = 1, `3` = 3, `/2` or bare `/` = 1/2, `3/2` = 1.5.
 */
function tokenUnits(suffix: string): number {
  if (suffix === '') return 1
  const found = /^(\d*)(?:\/(\d*))?$/.exec(suffix)
  if (found === null) return 1
  const top = found[1] === '' ? 1 : Number(found[1])
  if (found[2] === undefined) return top
  const bottom = found[2] === '' ? 2 : Number(found[2])
  return bottom === 0 ? top : top / bottom
}

/**
 * Read the Vocal voice of a YuE2-shaped ABC score.
 *
 * The voices interleave line by line (`V: Vocal` / `V: Ins`), each carrying
 * its own clock; rests pad both to the same length, so the vocal clock is the
 * song clock. Sections are `% name` comments. Only note ONSETS and rest runs
 * matter here — octave, pitch and ornamentation are the engraver's business.
 */
function parseScore(abc: string): ParsedScore | null {
  const meterWhole = fraction(/^M:(.*)$/m.exec(abc)?.[1].trim() ?? undefined) ?? 1
  const unitWhole = fraction(/^L:(.*)$/m.exec(abc)?.[1] ?? undefined)
  if (unitWhole === undefined) return null
  const unitsPerBar = meterWhole / unitWhole

  const qLine = /^Q:(.*)$/m.exec(abc)?.[1].trim() ?? ''
  const qParts = /^(\d+)\s*\/\s*(\d+)\s*=\s*(\d+)/.exec(qLine)
  const qNoteWhole = qParts === null ? 1 / 4 : Number(qParts[1]) / Number(qParts[2])
  const qBpm = qParts === null ? 120 : Number(qParts[3])
  const secondsPerUnit = (60 / qBpm) / (qNoteWhole / unitWhole)
  const beatUnits = qNoteWhole / unitWhole

  const sections: AbcSection[] = []
  const clocks = new Map<string, number>()
  let voice: string | null = null
  let sawVoiceDeclaration = false
  let section: AbcSection | null = null
  let vocalEndUnits = 0
  let anyEndUnits = 0

  for (const rawLine of abc.split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue
    // `V: Vocal clef=…` both declares (header) and switches (body); treating
    // every V: line as a switch is safe because declarations precede K: and
    // carry no notes.
    if (/^V:/.test(line)) {
      sawVoiceDeclaration = true
      const name = /^V:\s*([^\s]+)/.exec(line)?.[1] ?? ''
      voice = name.toLowerCase().startsWith('vocal') ? 'vocal' : `ins:${name}`
      continue
    }
    if (line.startsWith('%')) {
      section = { name: line.slice(1).trim(), startUnits: clocks.get('vocal') ?? 0, notes: [] }
      sections.push(section)
      continue
    }
    if (/^[A-Za-z]:/.test(line)) continue
    // A body line before any V: switch belongs to the single voice of a
    // voiceless score; treat it as vocal so simple one-voice scores still time.
    const activeVoice = voice ?? 'vocal'
    const clockKey = sawVoiceDeclaration ? activeVoice : 'vocal'
    let clock = clocks.get(clockKey) ?? 0
    // Strip what carries no time: chord symbols, decorations, grace notes.
    const stripped = line
      .replace(/"[^"]*"/g, ' ')
      .replace(/![^!]*!/g, ' ')
      .replace(/\{[^}]*\}/g, ' ')
    const TOKEN = /\[([^\]]+)\](\d*(?:\/\d*)?)|(?<![A-Za-z])(\^{1,2}|_{1,2}|=)?([A-Ga-gzZ])([',]*)(\d*(?:\/\d*)?)(-)?/g
    let match
    while ((match = TOKEN.exec(stripped)) !== null) {
      const isChord = match[1] !== undefined
      const letter = isChord ? undefined : match[4]
      const suffix = isChord ? match[2] : match[6]
      let units = tokenUnits(suffix ?? '')
      if (letter === 'Z') {
        // Multi-measure rest: the count is bars, each bar is meter/L units.
        units = unitsPerBar * (suffix === '' ? 1 : Number(suffix))
      }
      const rest = isChord ? false : letter === 'z' || letter === 'Z'
      if (clockKey === 'vocal') {
        if (section !== null) {
          section.notes.push({ at: clock, units, rest })
        }
        vocalEndUnits = Math.max(vocalEndUnits, clock + units)
      }
      clock += units
      anyEndUnits = Math.max(anyEndUnits, clock)
    }
    clocks.set(clockKey, clock)
  }

  const usable = sections.filter(one => one.notes.some(note => !note.rest))
  if (usable.length === 0) return null

  // Phrase onsets: a phrase starts at the section's first vocal note, or at a
  // note that follows a rest of at least one tempo beat.
  const phrases: number[][] = []
  const sectionStartSeconds: number[] = []
  const sectionEndSeconds: number[] = []
  for (const one of sections) {
    const onsets: number[] = []
    let run = 0
    let seenNote = false
    let endUnits = one.startUnits
    for (const note of one.notes) {
      if (note.rest) {
        run += note.units
      } else {
        if (!seenNote || run >= beatUnits) onsets.push(note.at * secondsPerUnit)
        run = 0
        seenNote = true
      }
      endUnits = Math.max(endUnits, note.at + note.units)
    }
    phrases.push(onsets)
    sectionStartSeconds.push((one.notes.find(note => !note.rest)?.at ?? one.startUnits) * secondsPerUnit)
    sectionEndSeconds.push(endUnits * secondsPerUnit)
  }

  return {
    sections,
    scoreSeconds: anyEndUnits * secondsPerUnit,
    vocalSeconds: vocalEndUnits * secondsPerUnit,
    phrases,
    sectionStartSeconds,
    sectionEndSeconds,
  }
}

/** Total duration of a YuE2-shaped ABC score in seconds at its written tempo, or null when unusable. */
export function scoreDurationSeconds(abc: string | undefined): number | null {
  if (abc === undefined || abc.trim() === '') return null
  try {
    const parsed = parseScore(abc)
    return parsed === null || parsed.scoreSeconds <= 0 ? null : parsed.scoreSeconds
  } catch {
    return null
  }
}

/* ------------------------------------------------------------ timing */

/**
 * Time lyric lines against the score.
 *
 * Matching is greedy in order: each lyric section takes the next unused ABC
 * section of the same normalized name. Inside a matched section the lines use
 * the vocal phrase onsets when their counts agree, and are spread evenly over
 * the section's vocal span otherwise. Sections no ABC section claims (a
 * bridge or outro the score never labels) share the vocal time left after the
 * last matched section.
 */
export function lyricTimeline(lyrics: string, scoreAbc: string | undefined, audioSeconds: number | undefined): LyricTimeline {
  const lyricSections = parseLyricSections(lyrics)
  const flat: LyricLine[] = []
  for (const section of lyricSections) {
    for (const text of section.lines) flat.push({ text, section: section.name === '' ? undefined : section.name })
  }
  if (scoreAbc === undefined || scoreAbc.trim() === '') return { lines: flat, timed: false }

  let parsed: ParsedScore | null
  try {
    parsed = parseScore(scoreAbc)
  } catch {
    parsed = null
  }
  if (parsed === null || parsed.scoreSeconds <= 0) return { lines: flat, timed: false }

  // Only ABC sections with actual vocal notes participate — intro/interlude
  // are instrumental by construction in the YuE2 shape.
  const abcSections = parsed.sections
    .map((section, index) => ({ section, index }))
    .filter(one => one.section.notes.some(note => !note.rest))

  const scale = audioSeconds !== undefined && audioSeconds > 0 && parsed.scoreSeconds > 0
    ? audioSeconds / parsed.scoreSeconds
    : 1

  /** line start times aligned with `flat`, in score seconds before rescale. */
  const starts: (number | undefined)[] = flat.map(() => undefined)
  const flatIndex = new Map<number, number>() // lyric section index -> first flat row
  {
    let row = 0
    lyricSections.forEach((section, index) => {
      flatIndex.set(index, row)
      row += section.lines.length
    })
  }

  let cursor = 0 // abcSections scan position, monotonic
  let lastMatchedEnd = 0
  const unmatched: number[] = []
  lyricSections.forEach((lyricSection, lyricIndex) => {
    if (lyricSection.lines.length === 0) return
    const wanted = normalizeSectionName(lyricSection.name)
    let found = -1
    for (let scan = cursor; scan < abcSections.length; scan++) {
      if (normalizeSectionName(abcSections[scan].section.name) === wanted && wanted !== '') {
        found = scan
        break
      }
    }
    const firstRow = flatIndex.get(lyricIndex) ?? 0
    if (found < 0) {
      unmatched.push(lyricIndex)
      return
    }
    cursor = found + 1
    const abcIndex = abcSections[found].index
    const onsets = parsed.phrases[abcIndex]
    const spanStart = parsed.sectionStartSeconds[abcIndex]
    const spanEnd = parsed.sectionEndSeconds[abcIndex]
    lastMatchedEnd = Math.max(lastMatchedEnd, spanEnd)
    const count = lyricSection.lines.length
    lyricSection.lines.forEach((_, lineIndex) => {
      let start: number
      if (onsets.length === count) {
        start = onsets[lineIndex]
      } else {
        const span = Math.max(spanEnd - spanStart, 0.5)
        start = spanStart + (span * lineIndex) / count
      }
      starts[firstRow + lineIndex] = start
    })
  })

  // Leftovers share the vocal time after the last matched section; when
  // nothing matched at all they spread across the whole vocal span.
  if (unmatched.length > 0) {
    const tailStart = lastMatchedEnd
    const tailEnd = Math.max(parsed.vocalSeconds, tailStart + 1)
    const rows = unmatched.flatMap(index => {
      const first = flatIndex.get(index) ?? 0
      return lyricSections[index].lines.map((_, lineIndex) => first + lineIndex)
    })
    rows.forEach((row, position) => {
      starts[row] = tailStart + ((tailEnd - tailStart) * position) / Math.max(rows.length, 1)
    })
  }

  const lines: LyricLine[] = flat.map((line, index) => ({
    ...line,
    start: starts[index] === undefined ? undefined : starts[index] * scale,
  }))
  if (lines.every(line => line.start === undefined)) return { lines: flat, timed: false }
  return { lines, timed: true }
}
