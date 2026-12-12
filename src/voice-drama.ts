/** Pure drama timeline/export planning for the voice workbench. */

import type { VoiceDramaLine } from './protocol.ts'

export interface DramaTimelineRow {
  line: VoiceDramaLine
  start: number
  end: number
  duration: number
}

/**
 * Place lines on the export timeline.
 *
 * SRT-imported cue starts are honoured when possible; if a line overruns the
 * next cue, following lines are pushed forward and a warning is emitted. Blank
 * paragraph gaps are wider than ordinary sentence gaps.
 */
export function computeDramaTimeline(
  lines: readonly VoiceDramaLine[],
  durations: ReadonlyMap<string, number>,
  sentenceGapSeconds = 0.25,
  paragraphGapSeconds = 0.6,
): { rows: DramaTimelineRow[]; warnings: string[] } {
  const rows: DramaTimelineRow[] = []
  const warnings: string[] = []
  let cursor = 0
  for (const line of lines) {
    const duration = durations.get(line.id) ?? 0
    if (duration <= 0) continue
    let start = line.start ?? cursor
    if (start < cursor) {
      warnings.push(`「${line.text.slice(0, 18)}」前一行超出原字幕时间，后续台词已顺延。`)
      start = cursor
    }
    const end = start + duration
    rows.push({ line, start: Number(start.toFixed(3)), end: Number(end.toFixed(3)), duration })
    cursor = end + (line.paragraphAfter === true ? paragraphGapSeconds : sentenceGapSeconds)
  }
  return { rows, warnings: [...new Set(warnings)] }
}

/** Safe stem filename for a role. */
export function dramaRoleFileName(role: string): string {
  const cleaned = role.trim().replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return `stems/${cleaned === '' ? '旁白' : cleaned}.wav`
}
