/**
 * The karaoke lyrics panel: lines light up with the song.
 *
 * Timing comes from the score through `lyricTimeline` — never from the wall
 * clock — so the highlight, the click-to-seek and the player's progress bar
 * cannot disagree. The panel scrolls inside its own container and never the
 * page: timed lyrics chase the current line into the middle, untimed lyrics
 * (no usable score) scroll in proportion to playback progress and stay
 * inert to clicks.
 */

import { useEffect, useMemo, useRef } from 'react'
import type { LyricTimeline } from '../music-lyrics-timing.ts'
import { tt } from './helpers.ts'
import css from './music-panel.module.css'

/** The last timed line whose start has passed, or -1 before the first. */
export function activeLyricIndex(lines: LyricTimeline['lines'], seconds: number): number {
  let found = -1
  lines.forEach((line, index) => {
    if (line.start !== undefined && line.start <= seconds + 0.05) found = index
  })
  return found
}

export function LyricsPanel({ timeline, currentTime, duration, onSeek }: {
  timeline: LyricTimeline
  currentTime: number
  duration: number | undefined
  onSeek: (seconds: number) => void
}) {
  const scrollHost = useRef<HTMLDivElement | null>(null)
  const active = useMemo(
    () => (timeline.timed ? activeLyricIndex(timeline.lines, currentTime) : -1),
    [timeline, currentTime],
  )

  // Timed: keep the current line in the middle of the panel's own scroller.
  useEffect(() => {
    if (!timeline.timed || active < 0) return
    const host = scrollHost.current
    const line = host?.querySelector(`[data-line-index="${active}"]`)
    if (host == null || line == null) return
    const lineBox = line.getBoundingClientRect()
    const hostBox = host.getBoundingClientRect()
    const target = host.scrollTop + (lineBox.top - hostBox.top) - host.clientHeight / 2 + lineBox.height / 2
    host.scrollTo({ top: Math.max(0, target), behavior: 'smooth' })
  }, [active, timeline.timed])

  // Untimed: scroll in proportion to playback progress.
  useEffect(() => {
    if (timeline.timed) return
    const host = scrollHost.current
    if (host == null || duration === undefined || duration <= 0) return
    const progress = Math.min(1, Math.max(0, currentTime / duration))
    host.scrollTop = progress * Math.max(0, host.scrollHeight - host.clientHeight)
  }, [currentTime, duration, timeline.timed])

  return (
    <div className={css.detailCard} data-music-lyrics-panel="">
      <div className={css.lyricsTitle}>{tt('music.lyrics.detail')}</div>
      <div ref={scrollHost} className={css.lyricsScroll} data-music-lyrics-scroll="">
        {timeline.lines.map((line, index) => (
          <div key={index} className={css.lyricLineWrap}>
            {index === 0 || timeline.lines[index - 1]?.section !== line.section
              ? (line.section !== undefined ? <div className={css.lyricSection}>{line.section}</div> : null)
              : null}
            {timeline.timed && line.start !== undefined ? (
              <button
                type="button"
                data-line-index={index}
                className={index === active ? `${css.lyricLine} ${css.lyricLineActive}` : css.lyricLine}
                onClick={() => { if (line.start !== undefined) onSeek(line.start) }}
              >
                {line.text}
              </button>
            ) : (
              <div data-line-index={index} className={css.lyricLine}>{line.text}</div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
