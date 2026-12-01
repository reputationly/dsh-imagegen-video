/**
 * The lyrics tab: static reading until ASR timing arrives, karaoke after.
 *
 * Score-derived timing proved unreliable (YuE2 reorganizes sections against
 * the ABC plan), so the timing comes from recognizing the sung audio itself.
 * Without it the panel stays a comfortable static read; with it the current
 * line highlights on the player's clock, scrolls inside the panel only, and
 * clicking a line seeks the song there.
 */

import { useEffect, useRef, useState } from 'react'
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
  const [edgePadding, setEdgePadding] = useState(0)
  useEffect(() => {
    const box = scrollRef.current
    if (box === null || !karaoke) return
    const measure = (): void => { setEdgePadding(Math.max(24, box.clientHeight / 2)) }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    return () => { observer.disconnect() }
  }, [karaoke])
  useEffect(() => {
    if (active < 0) return
    const box = scrollRef.current
    const row = box?.querySelector<HTMLElement>(`[data-line-index="${active}"]`)
    if (box === null || row === undefined || row === null) return
    // offsetTop is not anchored to this scroll box once wrappers participate in
    // layout; measure in viewport coordinates instead, then translate back into
    // scrollTop. The active line belongs at the panel's optical centre.
    const rowBox = row.getBoundingClientRect()
    const scrollBox = box.getBoundingClientRect()
    const rowTopInContent = rowBox.top - scrollBox.top + box.scrollTop
    const top = rowTopInContent - box.clientHeight / 2 + rowBox.height / 2
    if (Math.abs(box.scrollTop - top) > rowBox.height * 0.75) box.scrollTo({ top, behavior: 'smooth' })
  }, [active])
  return (
    <div ref={scrollRef} className={css.lyricsScroll} data-music-lyrics-scroll="">
      <div className={css.lyricsInner}>
        {karaoke ? <div aria-hidden="true" style={{ height: edgePadding, flex: 'none' }} /> : null}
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
        {karaoke ? <div aria-hidden="true" style={{ height: edgePadding, flex: 'none' }} /> : null}
      </div>
    </div>
  )
}
