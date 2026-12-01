/**
 * Layout-acceptance entry for the music workbench result view.
 *
 * Renders the REAL `MusicPanel` with a stubbed host, inside the same wrapper
 * the shell gives it (`data-workspace='music'` on a flex parent), so real
 * Chromium can measure the geometry `scripts/verify-music-layout.mjs` asserts.
 *
 * Fixtures are chosen with `?case=`:
 *  - `selected` (default): one scored song selected in the now-playing column
 *    — the view from the user's bug report.
 *  - `bgm`: a video-scored entry (mix block) plus a running task card.
 */

import { createRoot } from 'react-dom/client'
import type { ImageGenApi } from '../src/client/api.ts'
import { MusicPanel } from '../src/client/MusicPanel.tsx'
import type { MusicHistoryEntry, MusicTask } from '../src/protocol.ts'

/** A tiny valid WAV, so the preview's audio controls render a real duration. */
function previewWavDataUri(seconds = 1): string {
  const sampleRate = 8000
  const samples = Math.max(1, Math.floor(sampleRate * seconds))
  const bytes = new Uint8Array(44 + samples * 2)
  const view = new DataView(bytes.buffer)
  const text = (offset: number, value: string): void => {
    for (let index = 0; index < value.length; index++) bytes[offset + index] = value.charCodeAt(index)
  }
  text(0, 'RIFF')
  view.setUint32(4, 36 + samples * 2, true)
  text(8, 'WAVE')
  text(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  text(36, 'data')
  view.setUint32(40, samples * 2, true)
  for (let index = 0; index < samples; index++) {
    view.setInt16(44 + index * 2, Math.round(Math.sin(index / sampleRate * Math.PI * 2 * 440) * 600), true)
  }
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 1024) {
    binary += String.fromCharCode(...bytes.slice(offset, offset + 1024))
  }
  return `data:audio/wav;base64,${btoa(binary)}`
}

const audio = { url: previewWavDataUri(12), mime: 'audio/wav', bytes: 192_044, duration: 12 }

/** A YuE2-shaped score: intro rests, then verse/pre-chorus/chorus vocal phrases. */
const PREVIEW_ABC = `X:1
T:
M:4/4
L:1/32
Q:1/4=86
V: Vocal clef=treble name="Vocal Melody" snm="Vocal"
V: Ins clef=treble name="Ins Melody" snm="Inst."
K:Bb
% intro
V: Vocal
z24z4"Bb"z4|"Bb"z32|
V: Ins
Z|z16z4d'4f'4g'4|
% verse
V: Vocal
"Bb"z4d2c2d4c2d4f6f4z4|"Dm7"c2d2c2d2c4B2d6c4z8|"Ebmaj7"z4B4B4G2B6G4B4c2B2|"Bb"c2d4c2d4c2B4d6z8|
V: Ins
Z4|
% chorus
V: Vocal
"Bb"z4d2c2d4c2d4f6f4z4|"Dm7"c2d2c2d2c4B2d6c4z8|"Ebmaj7"z4B4B4G2B6G4B4c2B2|"Bb"c2d4c2d4c2B4d6z8|
V: Ins
Z4|
`

const PREVIEW_LYRICS = `[Verse]
晚霞落在回家的路口
风把一周的疲惫吹瘦
便利店的灯亮起来
影子被拉得很长很长
[Chorus]
我们慢慢走 不急着回头
把今天唱成温柔
晚风穿过整条街
路灯一盏一盏亮
把烦恼留在身后
明天又是新的一天`

const songEntry: MusicHistoryEntry = {
  id: 'preview-music-entry-1',
  createdAt: Date.now() - 1000 * 60 * 12,
  title: '周五晚霞',
  play: 'song',
  tier: 'standard',
  prompt: '周五下班路上看到晚霞的中文轻流行，温柔但松弛',
  lyrics: PREVIEW_LYRICS,
  durationSeconds: 54,
  seed: 20250308,
  channel: '默认渠道',
  model: 'music2',
  priceCny: 0.12,
  audios: [audio],
  scoreAbc: PREVIEW_ABC,
  upstreamTaskId: 'preview-upstream-1',
  lyricTiming: {
    source: 'asr',
    providerId: 'sensevoice-local',
    createdAt: Date.now() - 1000 * 60 * 10,
    matchedRatio: 0.76,
    offsetSeconds: 0,
    lines: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(index => ({ index, start: 0.5 + index * 1.2, matched: true })),
  },
}

const bgmEntry: MusicHistoryEntry = {
  ...songEntry,
  id: 'preview-music-entry-bgm',
  title: '预告片配乐',
  play: 'video-bgm',
  scoreAbc: undefined,
  lyrics: undefined,
  targetVideo: { url: 'data:video/mp4;base64,', mime: 'video/mp4', duration: 12.4, title: 'clip.mp4' },
  mixVideo: { url: 'data:video/mp4;base64,', mime: 'video/mp4', duration: 12.4 },
}

const runningTask: MusicTask = {
  id: 'preview-music-task-1',
  request: { play: 'song', prompt: '雨夜霓虹的粤语流行，带一点怀旧', tier: 'standard' },
  status: 'running',
  createdAt: Date.now() - 1000 * 34,
  startedAt: Date.now() - 1000 * 30,
  stage: 'rendering',
  upstreamTaskId: 'preview-upstream-task',
}

const variant = new URLSearchParams(window.location.search).get('case') ?? 'selected'
// A driver may inject real library entries before the bundle runs (used for
// manual screenshots against actual generated music; never committed data).
const overrideEntries = (window as unknown as { __MUSIC_PREVIEW_ENTRIES__?: MusicHistoryEntry[] }).__MUSIC_PREVIEW_ENTRIES__
const secondEntry: MusicHistoryEntry = {
  ...songEntry,
  id: 'preview-music-entry-2',
  title: '半夜便利店的灯',
  createdAt: Date.now() - 1000 * 60 * 95,
  scoreAbc: undefined,
  lyricTiming: undefined,
}
const musicHistory: MusicHistoryEntry[] = overrideEntries ?? (variant === 'empty' ? [] : variant === 'bgm' ? [bgmEntry, songEntry] : [songEntry, secondEntry])
const musicTasks: MusicTask[] = variant === 'bgm' ? [runningTask] : []

const api = {
  musicTaskSubmit: async () => { throw new Error('preview does not submit') },
  musicTaskList: async () => musicTasks,
  musicTaskCancel: async () => {},
  musicTaskRetry: async () => { throw new Error('preview does not retry') },
  musicWriteLyrics: async (input) => {
    ;(window as unknown as { __lastLyricRequest?: unknown }).__lastLyricRequest = input
    return '[Verse]\npreview'
  },
  musicHistoryList: async () => musicHistory,
  musicHistoryRemove: async () => musicHistory,
  musicHistoryClear: async () => [],
  musicMixVideo: async () => { throw new Error('preview does not mix') },
  musicLyricsTimingStatus: async () => ({ available: false }),
  musicLyricsTiming: async () => musicHistory,
  musicLyricsTimingOffset: async () => musicHistory,
} as unknown as ImageGenApi

const host = document.querySelector('[data-music-layout-host]')
if (host === null) throw new Error('preview page did not provide the host container')
createRoot(host).render(
  <MusicPanel
    api={api}
    active
    onAddToCanvas={() => {}}
    onVideoTargetHandled={() => {}}
    onVideoProduced={() => {}}
  />,
)
