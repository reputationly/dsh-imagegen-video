/**
 * The ABC score drawn as notation, following the audio.
 *
 * Engraving is local through abcjs; nothing is fetched and no soundfont is
 * downloaded (there is deliberately no synth playback — the real audio is the
 * sound). While the song plays, the notes sounding at the player's clock are
 * marked and a cursor line sits before them; clicking a note seeks the audio
 * to that moment. abcjs times its note events at the score's own tempo, so cue
 * times are rescaled onto the real audio length exactly like the lyrics —
 * YuE2 writes tempo as conditioning, not as a hard grid.
 *
 * Multi-measure rests (`Z4`) are expanded into whole-bar rests for the DRAWING
 * only: abcjs widens a line far past the panel when one voice holds a `Z4`
 * beside bars of notes in the other. The stored score keeps its `Z`.
 */

import { useEffect, useRef, useState } from 'react'
// The basic build carries engraving and note timings without the synth/editor
// halves of the full index (no soundfont playback is out of scope by design),
// which keeps roughly a megabyte of dead code out of the client bundle.
import abcjs from 'abcjs/dist/abcjs-basic-min.js'
import { tt } from './helpers.ts'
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
}

/**
 * Where each moment of the score is drawn and when it sounds. abcjs times its
 * events in milliseconds at the beat `setTiming` was given; converting through
 * whole notes at the score's own tempo puts them on the same clock the lyric
 * timing uses.
 */
function scoreCues(tune: abcjs.TuneObject): Cue[] {
  const audio = tune.setUpAudio({})
  const wholeSeconds = 240 / (audio.tempo !== undefined && audio.tempo > 0 ? audio.tempo : 120)
  const wholesPerSecond = (tune.getBeatLength() * tune.getBpm()) / 60
  tune.setTiming(0, 0)
  const timings = (tune as unknown as { noteTimings?: abcjs.NoteTimingEvent[] }).noteTimings ?? []
  return timings
    .filter(event => event.type === 'event' && event.left !== undefined && event.top !== undefined && event.height !== undefined)
    .map(event => ({
      at: (event.milliseconds / 1000) * wholesPerSecond * wholeSeconds,
      left: event.left as number,
      top: event.top as number,
      height: event.height as number,
      elements: (event.elements ?? []).flat() as Element[],
    }))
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

export function MusicScoreView({ abc, currentTime, playing, scale, onSeek }: {
  abc: string
  /** Audio clock in seconds. */
  currentTime: number
  playing: boolean
  /** audioSeconds / scoreSeconds — the same rescale the lyrics use. */
  scale: number
  onSeek: (seconds: number) => void
}) {
  const host = useRef<HTMLDivElement | null>(null)
  const cuesRef = useRef<Cue[]>([])
  const cursor = useRef<SVGLineElement | null>(null)
  const shown = useRef(-1)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const element = host.current
    if (element === null) return
    let rendered: abcjs.TuneObject[] = []
    try {
      element.innerHTML = ''
      rendered = abcjs.renderAbc(element, engravedScore(abc), {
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
          if (cue !== undefined) onSeek(cue.at * scale)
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
      for (const el of host.current?.querySelectorAll('.score-sounding') ?? []) el.classList.remove('score-sounding')
    }
  // The listener closes over scale/onSeek, but re-engraving on every seek
  // prop change is worse than reading them live.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [abc])

  // Follow the audio clock: mark the sounding notes and put the cursor before
  // them. Score time = audio time / scale.
  useEffect(() => {
    if (!playing) return
    const scoreTime = scale > 0 ? currentTime / scale : currentTime
    const index = cueIndex(cuesRef.current, scoreTime)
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
    // A new line of music scrolls into view inside the score's own container;
    // notes on the same line never move anything. scrollIntoView would drag
    // every outer scroller along, so the container's scrollTop is set by hand.
    if (before === undefined || before.top !== cue.top) {
      const note = cue.elements[0]
      const scroller = host.current?.parentElement
      if (note !== undefined && scroller !== null && scroller !== undefined) {
        const noteBox = note.getBoundingClientRect()
        const scrollerBox = scroller.getBoundingClientRect()
        if (noteBox.top < scrollerBox.top || noteBox.bottom > scrollerBox.bottom) {
          const target = scroller.scrollTop + (noteBox.top - scrollerBox.top) - scroller.clientHeight / 2
          scroller.scrollTo({ top: Math.max(0, target), behavior: 'smooth' })
        }
      }
    }
  }, [currentTime, playing, scale])

  return (
    <div className={css.scoreEngrave} data-music-score="">
      {failed ? <div className={css.warning}>{tt('music.score.unavailable')}</div> : null}
      <div ref={host} className={css.scoreEngraveHost} />
    </div>
  )
}
