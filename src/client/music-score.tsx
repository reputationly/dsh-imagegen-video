/**
 * The ABC score drawn as notation, with its own playback.
 *
 * Engraving is local through abcjs; nothing is fetched and no soundfont is
 * downloaded. 「播放乐谱」 plays the score through a small WebAudio synth
 * (music-synth.ts) whose AudioContext clock is the only clock — the cursor
 * and the sounding-note marks follow it, so what is marked is what is heard.
 * Clicking a note starts playback at that note. Score playback and the song
 * player are mutually exclusive: the parent pauses the song whenever
 * `onPlaybackChange(true)` fires and stops the score when the song starts.
 *
 * Multi-measure rests (`Z4`) are expanded into whole-bar rests for the DRAWING
 * only: abcjs widens a line far past the panel when one voice holds a `Z4`
 * beside bars of notes in the other. The stored score keeps its `Z`.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
// The basic build carries engraving and note timings without the synth/editor
// halves of the full index; playback here is our own WebAudio synth.
import abcjs from 'abcjs/dist/abcjs-basic-min.js'
import { tt } from './helpers.ts'
import { ScoreSynth, type SynthNote } from './music-synth.ts'
import css from './music-panel.module.css'

const fraction = (text: string): number | null => {
  const found = /^\s*(\d+)\s*\/\s*(\d+)/.exec(text)
  if (found === null) return null
  const value = Number(found[1]) / Number(found[2])
  return value > 0 ? value : null
}

/** The bar in units of the default note length, or null when the header does not say. */
const barUnits = (abc: string): number | null => {
  const meterLine = /^M:(.*)$/m.exec(abc)?.[1].trim()
  const lengthLine = /^L:(.*)$/m.exec(abc)?.[1]
  const meter = meterLine === 'C' ? 1 : meterLine === 'C|' ? 1 : meterLine !== undefined ? fraction(meterLine) : null
  const length = lengthLine !== undefined ? fraction(lengthLine) : null
  if (!meter || !length) return null
  const units = meter / length
  return Number.isInteger(units) ? units : null
}

/** The score as it is engraved: `Z4` expanded into that many whole-bar rests. */
export function engravedScore(abc: string): string {
  const units = barUnits(abc)
  if (units === null) return abc
  return abc
    .split('\n')
    .map(line => (/^[A-Za-z]:/.test(line) || line.startsWith('%')
      ? line
      : line.replace(/(^|[|\s\]])Z(\d*)(?=\s*(\||$))/g, (_, before: string, count: string) => {
        const bars = count === '' ? 1 : Number(count)
        return `${before}${Array.from({ length: bars }, () => `z${units}`).join('|')}`
      })))
    .join('\n')
}

/** One moment of the engraved score: when it sounds (score seconds) and where it is drawn. */
interface Cue {
  at: number
  left: number
  top: number
  height: number
  elements: Element[]
  notes: SynthNote[]
}

/**
 * Where each moment of the score is drawn, when it sounds, and which pitches
 * it carries. abcjs times its events in milliseconds at the beat `setTiming`
 * was given; converting through whole notes at the score's own tempo puts
 * them on seconds. abcjs numbers instruments in voice declaration order —
 * YuE2 declares `V: Vocal` first, so the lowest instrument number is the
 * vocal line and sings sustained; the rest is plucked.
 */
function scoreCues(tune: abcjs.TuneObject): Cue[] {
  const audio = tune.setUpAudio({})
  const wholeSeconds = 240 / (audio.tempo !== undefined && audio.tempo > 0 ? audio.tempo : 120)
  const wholesPerSecond = (tune.getBeatLength() * tune.getBpm()) / 60
  tune.setTiming(0, 0)
  const timings = (tune as unknown as { noteTimings?: abcjs.NoteTimingEvent[] }).noteTimings ?? []
  return timings
    .filter(event => event.type === 'event' && event.left !== undefined && event.top !== undefined && event.height !== undefined)
    .map(event => {
      const at = (event.milliseconds / 1000) * wholesPerSecond * wholeSeconds
      const secondsPerMeasure = (event.millisecondsPerMeasure / 1000) * wholesPerSecond * wholeSeconds
      const pitches = event.midiPitches ?? []
      const instruments = new Set(pitches.map(p => p.instrument))
      const vocal = instruments.size > 0 ? Math.min(...instruments) : 0
      const notes: SynthNote[] = pitches.map(p => ({
        pitch: p.pitch,
        start: at,
        // abcjs hands pitch durations in measures (newer builds name the field
        // durationInMeasures); converting to seconds uses the measure length.
        duration: Math.max(0.1, (((p as { durationInMeasures?: number }).durationInMeasures ?? p.duration) as number) * secondsPerMeasure * 0.92),
        voice: p.instrument === vocal ? 'vocal' as const : 'ins' as const,
      }))
      return {
        at,
        left: event.left as number,
        top: event.top as number,
        height: event.height as number,
        elements: (event.elements ?? []).flat() as Element[],
        notes,
      }
    })
    .sort((a, b) => a.at - b.at)
}

/** The last cue that has started by `seconds`, or -1 before the first. */
export function cueIndex(cues: readonly { at: number }[], seconds: number): number {
  let low = 0
  let high = cues.length - 1
  let found = -1
  while (low <= high) {
    const middle = (low + high) >> 1
    if ((cues[middle]?.at ?? Infinity) <= seconds + 0.01) {
      found = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return found
}

/** The cursor line in the engraved score, made on first use; the engraving replaces it on a new score. */
function cursorLine(host: HTMLDivElement | null, kept: React.MutableRefObject<SVGLineElement | null>): SVGLineElement | null {
  if (kept.current?.isConnected === true) return kept.current
  const svg = host?.querySelector('svg')
  if (svg == null) return null
  const line = document.createElementNS('http://www.w3.org/2000/svg', 'line')
  line.setAttribute('class', 'score-cursor')
  line.setAttribute('visibility', 'hidden')
  line.setAttribute('stroke-width', '1.6')
  svg.appendChild(line)
  kept.current = line
  return line
}

/** What the parent uses to stop the score when the song starts. */
export interface ScoreHandle {
  stop: () => void
}

export function MusicScoreView({ abc, showAbcText, onToggleAbcText, onEditScore, downloadHref, downloadName, scoreRef, onPlaybackChange }: {
  abc: string
  showAbcText: boolean
  onToggleAbcText: () => void
  onEditScore: () => void
  downloadHref: string
  downloadName: string
  scoreRef?: React.MutableRefObject<ScoreHandle | null>
  /** true when score playback starts, false when it ends or is stopped. */
  onPlaybackChange: (playing: boolean) => void
}) {
  const host = useRef<HTMLDivElement | null>(null)
  // The parent rebuilds its player object every render, so this prop changes
  // identity constantly; callbacks must read it through a ref or the synth
  // effect would tear down and recreate the AudioContext mid-playback.
  const onPlaybackChangeRef = useRef(onPlaybackChange)
  useEffect(() => { onPlaybackChangeRef.current = onPlaybackChange })
  const cuesRef = useRef<Cue[]>([])
  const cursor = useRef<SVGLineElement | null>(null)
  const shown = useRef(-1)
  const synthRef = useRef<ScoreSynth | null>(null)
  const playingRef = useRef(false)
  const [playing, setPlaying] = useState(false)
  const [failed, setFailed] = useState(false)

  /** Move the cursor and sounding marks to score time `seconds`. */
  const paintCursor = useCallback((seconds: number): void => {
    const index = cueIndex(cuesRef.current, seconds)
    if (index === shown.current) return
    const before = cuesRef.current[shown.current]
    for (const el of before?.elements ?? []) el.classList.remove('score-sounding')
    shown.current = index
    const cue = cuesRef.current[index]
    if (cue === undefined) {
      cursor.current?.setAttribute('visibility', 'hidden')
      return
    }
    for (const el of cue.elements) el.classList.add('score-sounding')
    const line = cursorLine(host.current, cursor)
    if (line !== null) {
      line.setAttribute('x1', String(cue.left - 2))
      line.setAttribute('x2', String(cue.left - 2))
      line.setAttribute('y1', String(cue.top))
      line.setAttribute('y2', String(cue.top + cue.height))
      line.setAttribute('visibility', 'visible')
    }
    if (before === undefined || before.top !== cue.top) {
      const note = cue.elements[0]
      const scroller = host.current?.closest('[data-score-scroll]') as HTMLElement | null
      if (note !== undefined && scroller != null) {
        const noteBox = note.getBoundingClientRect()
        const scrollerBox = scroller.getBoundingClientRect()
        if (noteBox.top < scrollerBox.top || noteBox.bottom > scrollerBox.bottom) {
          const target = scroller.scrollTop + (noteBox.top - scrollerBox.top) - scroller.clientHeight / 2
          scroller.scrollTo({ top: Math.max(0, target), behavior: 'smooth' })
        }
      }
    }
  }, [])

  const clearMarks = useCallback((): void => {
    const cue = cuesRef.current[shown.current]
    for (const el of cue?.elements ?? []) el.classList.remove('score-sounding')
    shown.current = -1
    cursor.current?.setAttribute('visibility', 'hidden')
  }, [])

  const finishPlayback = useCallback((notify: boolean): void => {
    if (!playingRef.current) return
    playingRef.current = false
    setPlaying(false)
    clearMarks()
    if (notify) onPlaybackChangeRef.current(false)
  }, [clearMarks])

  useEffect(() => {
    const created = new ScoreSynth()
    created.onTick = seconds => {
      if (playingRef.current) paintCursor(seconds)
    }
    created.onEnded = () => { finishPlayback(true) }
    synthRef.current = created
    return () => {
      created.onEnded = null
      created.onTick = null
      created.stop(false)
      synthRef.current = null
    }
  }, [paintCursor, finishPlayback])

  const playFrom = useCallback((atSeconds: number): void => {
    const synth = synthRef.current
    if (synth === null) return
    const notes = cuesRef.current.flatMap(cue => cue.notes)
    if (notes.length === 0) return
    clearMarks()
    shown.current = -1
    synth.play(notes, atSeconds)
    if (!playingRef.current) {
      playingRef.current = true
      setPlaying(true)
      onPlaybackChangeRef.current(true)
    }
  }, [clearMarks])

  const stop = useCallback((): void => {
    synthRef.current?.stop(false)
    finishPlayback(true)
  }, [finishPlayback])

  useEffect(() => {
    if (scoreRef !== undefined) scoreRef.current = { stop }
    return () => {
      if (scoreRef !== undefined) scoreRef.current = null
    }
  }, [scoreRef, stop])

  const previousAbcRef = useRef(abc)
  useEffect(() => {
    if (previousAbcRef.current !== abc) {
      stop()
      previousAbcRef.current = abc
    }
  }, [abc, stop])

  useEffect(() => {
    const element = host.current
    if (element === null) return
    try {
      element.innerHTML = ''
      const rendered = abcjs.renderAbc(element, engravedScore(abc), {
        responsive: 'resize',
        add_classes: true,
        paddingtop: 4,
        paddingbottom: 4,
        paddingleft: 4,
        paddingright: 4,
        staffwidth: 720,
        wrap: { minSpacing: 1.6, maxSpacing: 2.8, preferredMeasuresPerLine: 4 },
        foregroundColor: 'currentColor',
        selectionColor: 'currentColor',
        clickListener: clicked => {
          const drawn = new Set<Element>((clicked.abselem as { elemset?: Element[] } | undefined)?.elemset ?? [])
          const cue = cuesRef.current.find(candidate => candidate.elements.some(part => drawn.has(part)))
          if (cue !== undefined) playFrom(cue.at)
        },
      }) as unknown as abcjs.TuneObject[]
      const first = rendered[0]
      const empty = first === undefined || first.lines.length === 0
      cuesRef.current = empty ? [] : scoreCues(first)
      cursor.current = null
      shown.current = -1
      setFailed(empty)
    } catch {
      cuesRef.current = []
      setFailed(true)
    }
    return () => {
      if (element.isConnected) {
        synthRef.current?.stop(false)
        playingRef.current = false
        setPlaying(false)
      }
      for (const el of element.querySelectorAll('.score-sounding')) el.classList.remove('score-sounding')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [abc, showAbcText])

  return (
    <div className={css.scoreTab} data-music-score-panel="">
      <div className={css.scoreToolbar}>
        <button type="button" className={css.smallButton} data-score-play="" disabled={failed} onClick={() => { playing ? stop() : playFrom(0) }}>
          {playing ? tt('music.score.stop') : tt('music.score.play')}
        </button>
        <button type="button" className={css.smallButton} onClick={onToggleAbcText} aria-pressed={showAbcText}>
          {showAbcText ? tt('music.score.notationView') : tt('music.score.abcText')}
        </button>
        <button type="button" className={css.smallButton} onClick={onEditScore}>{tt('music.scoreEdit')}</button>
        <a className={css.smallButton} href={downloadHref} download={downloadName}>{tt('music.scoreDownload')}</a>
      </div>
      {showAbcText ? (
        <pre className={css.scoreAbcText} data-score-scroll="">{abc}</pre>
      ) : (
        <div className={css.scoreEngrave} data-music-score="" data-score-scroll="">
          {failed ? <div className={css.warning}>{tt('music.score.unavailable')}</div> : null}
          <div ref={host} className={css.scoreEngraveHost} />
        </div>
      )}
    </div>
  )
}
