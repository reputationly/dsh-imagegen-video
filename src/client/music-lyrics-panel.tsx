/**
 * The lyrics tab: static reading, not karaoke.
 *
 * Score-derived timing proved unreliable (YuE2 reorganizes sections against
 * the ABC plan, so line placement was wrong), so lyrics no longer follow the
 * song: comfortable type, section tags as small muted labels, centered. The
 * panel scrolls inside itself and never moves the page.
 */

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

export function LyricsPanel({ lyrics }: { lyrics: string }) {
  const lines = parseLyricLines(lyrics)
  return (
    <div className={css.lyricsScroll} data-music-lyrics-scroll="">
      <div className={css.lyricsInner}>
        {lines.map((line, index) => (
          <div key={index} className={css.lyricLineWrap}>
            {index === 0 || lines[index - 1]?.section !== line.section
              ? (line.section !== undefined ? <div className={css.lyricSection}>{line.section}</div> : null)
              : null}
            <div data-line-index={index} className={css.lyricLine}>{line.text}</div>
          </div>
        ))}
      </div>
    </div>
  )
}
