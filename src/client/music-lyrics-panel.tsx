/**
 * The lyrics tab: static reading until ASR timing arrives, karaoke after.
 *
 * Score-derived timing proved unreliable (YuE2 reorganizes sections against
 * the ABC plan), so the timing comes from recognizing the sung audio itself.
 * Without it the panel stays a comfortable static read; with it the current
 * line highlights on the player's clock, scrolls inside the panel only, and
 * clicking a line seeks the song there.
 */

import { useEffect, useRef } from 'react'
import css from './music-panel.module.css'

interface LyricLine {
  section: string | undefined
  text: string
}

/** Split raw lyrics into lines with their section tags kept as labels. */
export function parseLyricLines(lyrics: string): LyricLine[] {
  const lines: LyricLine[] = []
  let section: string | undefined
  for (const raw of lyrics.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const tag = /^\[([^\]]+)\]$/.exec(line)
    if (tag !== null) {
      section = tag[1]
      continue
    }
    lines.push({ section, text: line })
  }
  return lines
}

export interface LyricTimingView {
  readonly offsetSeconds: number
  readonly lines: readonly { readonly index: number; readonly start: number; readonly matched: boolean }[]
}

export function LyricsPanel({ lyrics, timing, currentTime, onSeek }: {
  lyrics: string
  timing?: LyricTimingView
  currentTime?: number
  onSeek?: (seconds: number) => void
}) {
  const lines = parseLyricLines(lyrics)
  const karaoke = timing !== undefined && timing.lines.length > 0 && currentTime !== undefined && onSeek !== undefined
  const clock = (currentTime ?? 0) + (timing?.offsetSeconds ?? 0)
  let active = -1
  if (karaoke) {
    for (const line of timing.lines) {
      if (line.start <= clock && line.index < lines.length) active = line.index
    }
  }
  const scrollRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (active < 0) return
    const box = scrollRef.current
    const row = box?.querySelector<HTMLElement>(`[data-line-index="${active}"]`)
    if (box === null || row === undefined || row === null) return
    // Move the active line toward the middle inside the panel's own scroll
    // box; the page never follows it.
    const top = row.offsetTop - box.clientHeight / 2 + row.clientHeight / 2
    if (Math.abs(box.scrollTop - top) > row.clientHeight * 1.5) box.scrollTo({ top, behavior: 'smooth' })
  }, [active])
  return (
    <div ref={scrollRef} className={css.lyricsScroll} data-music-lyrics-scroll="">
      <div className={css.lyricsInner}>
        {lines.map((line, index) => (
          <div key={index} className={css.lyricLineWrap}>
            {index === 0 || lines[index - 1]?.section !== line.section
              ? (line.section !== undefined ? <div className={css.lyricSection}>{line.section}</div> : null)
              : null}
            {karaoke ? (
              <button
                type="button"
                data-line-index={index}
                data-active={active === index ? 'true' : undefined}
                className={active === index ? `${css.lyricLine} ${css.lyricLineActive}` : css.lyricLine}
                onClick={() => {
                  const timed = timing.lines.find(row => row.index === index)
                  if (timed !== undefined) onSeek(Math.max(0, timed.start - timing.offsetSeconds))
                }}
              >{line.text}</button>
            ) : (
              <div data-line-index={index} className={css.lyricLine}>{line.text}</div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
