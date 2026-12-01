/**
 * Music workbench: the first music play mode (写歌).
 *
 * The panel deliberately exposes intent and capability, never a model picker.
 * The host routing layer chooses the engine from tier + precision controls; the
 * UI never shows prices, only what each route can do.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ImageGenApi } from './api.ts'
import { errorMessage, tt } from './helpers.ts'
import type { MusicGenerateRequest, MusicHistoryEntry, MusicPlay, MusicTaskSummary, MusicTier, MusicVideoTarget } from '../protocol.ts'
import { alternateMusicRequest, COVER_REFERENCE_MAX_BYTES, lyricUnits, MUSIC2_LYRIC_UNITS_MAX, routeMusic, YUE2_ABC_MAX_CHARS } from '../music-model-catalog.ts'
import css from './music-panel.module.css'
import { useAudioPlayer, PlayerBar, InlinePlayer } from './music-player.tsx'
import { onTablistKeyDown, tabIndexFor } from './tablist.ts'
import { Download, ImagePlus, MoreHorizontal } from 'lucide-react'
import { LyricsPanel } from './music-lyrics-panel.tsx'
import { captureLyricChunks } from './music-lyric-capture.ts'
import { MusicScoreView, type ScoreHandle } from './music-score.tsx'

const POLL_INTERVAL_MS = 5_000
const VOCAL_LANGUAGES = [
  { value: 'zh', label: '中文', assistant: '中文' },
  { value: 'en', label: 'English', assistant: 'English' },
  { value: 'ja', label: '日本語', assistant: 'Japanese' },
  { value: 'ko', label: '한국어', assistant: 'Korean' },
  { value: 'ru', label: 'Русский', assistant: 'Russian' },
] as const

function normalizeVocalLanguage(value: string): string {
  const trimmed = value.trim()
  const lowered = trimmed.toLowerCase()
  const legacy: Record<string, string> = { mandarin: 'zh', 'mandarin chinese': 'zh', chinese: 'zh', japanese: 'ja', korean: 'ko', russian: 'ru', english: 'en' }
  const direct = VOCAL_LANGUAGES.find(language => language.value === lowered || language.label === trimmed)
  const mapped = Object.prototype.hasOwnProperty.call(legacy, lowered) ? legacy[lowered] : undefined
  return direct?.value ?? mapped ?? trimmed
}

function assistantLanguage(value: string): string | undefined {
  return VOCAL_LANGUAGES.find(language => language.value === normalizeVocalLanguage(value))?.assistant
}

const LYRIC_SEGMENTS = ['Intro', 'Verse', 'Chorus', 'Bridge', 'Outro'] as const

function elapsedSeconds(task: MusicTaskSummary, now: number): number {
  const start = task.status === 'running' && task.startedAt !== undefined ? task.startedAt : task.createdAt
  return Math.max(0, Math.floor((now - start) / 1000))
}

interface MusicPanelProps {
  api: ImageGenApi
  active?: boolean
  /**
   * Put one history entry's audio on the canvas.
   *
   * The host copies the bytes into the canvas asset library; the music history
   * keeps only 30 entries, so a canvas must not depend on it still being there.
   */
  onAddToCanvas?: (entryId: string) => void
  /**
   * The clip a 「配乐」 click is about.
   *
   * Consumed once: the panel switches to `video-bgm`, then tells the parent to
   * clear it, so returning to the music tab does not silently stay in a mode the
   * user left.
   */
  videoTarget?: MusicVideoTarget
  onVideoTargetHandled?: () => void
  /**
   * A scored clip was produced: the parent refreshes the video history and puts
   * the new clip back on the canvas it came from.
   */
  onVideoProduced?: (video: { url: string; mime: string; duration?: number; canvasId?: string; title?: string }) => void
}

function numericInput(value: string): number | undefined {
  if (value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function formatTime(value: number): string {
  return new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function statusLabel(status: MusicTaskSummary['status']): string {
  if (status === 'queued') return tt('music.status.queued')
  if (status === 'running') return tt('music.status.running')
  if (status === 'completed') return tt('music.status.completed')
  if (status === 'cancelled') return tt('music.status.cancelled')
  return tt('music.status.failed')
}

function playTitle(play: MusicPlay): string {
  if (play === 'video-bgm') return tt('music.title.videoBgm')
  if (play === 'instrumental') return tt('music.title.instrumental')
  if (play === 'cover') return tt('music.title.cover')
  if (play === 'score') return tt('music.title.score')
  return tt('music.title')
}

function playSubtitle(play: MusicPlay): string {
  if (play === 'video-bgm') return tt('music.subtitle.videoBgm')
  if (play === 'instrumental') return tt('music.subtitle.instrumental')
  if (play === 'cover') return tt('music.subtitle.cover')
  if (play === 'score') return tt('music.subtitle.score')
  return tt('music.subtitle')
}

function promptPlaceholder(play: MusicPlay): string {
  if (play === 'video-bgm') return tt('music.prompt.videoBgmPlaceholder')
  if (play === 'instrumental') return tt('music.prompt.instrumentalPlaceholder')
  if (play === 'cover') return tt('music.prompt.coverPlaceholder')
  if (play === 'score') return tt('music.prompt.scorePlaceholder')
  return tt('music.prompt.placeholder')
}

function submitLabel(play: MusicPlay): string {
  if (play === 'video-bgm') return tt('music.submit.videoBgm')
  if (play === 'instrumental') return tt('music.submit.instrumental')
  if (play === 'cover') return tt('music.submit.cover')
  if (play === 'score') return tt('music.submit.score')
  return tt('music.submit')
}


function audioDownloadName(title: string, mediaType: string): string {
  const stem = title.trim().replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').slice(0, 80) || 'music'
  const extension = mediaType.includes('wav') ? 'wav' : mediaType.includes('ogg') ? 'ogg' : mediaType.includes('mp4') || mediaType.includes('aac') ? 'm4a' : 'mp3'
  return `${stem}.${extension}`
}

type NativeFileSaver = {
  save(request: { url: string; name?: string; mediaType?: string; mode: 'download' | 'saveAs' }): Promise<{ status: 'cancelled' | 'requested' } | { status: 'saved'; path: string }>
}

function nativeFileSaver(): NativeFileSaver | undefined {
  return (window as Window & { dshDesktop?: { fileActions?: NativeFileSaver } }).dshDesktop?.fileActions
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => { resolve(String(reader.result ?? '')) }
    reader.onerror = () => { reject(reader.error ?? new Error('read failed')) }
    reader.readAsDataURL(blob)
  })
}

function validateAbcText(value: string): string | undefined {
  const abc = value.trim()
  if (abc === '') return tt('music.scoreEditor.errorEmpty')
  if (abc.length > YUE2_ABC_MAX_CHARS) return tt('music.scoreEditor.errorTooLong', { max: YUE2_ABC_MAX_CHARS })
  if (!/^X\s*:/m.test(abc) || !/^K\s*:/m.test(abc)) return tt('music.scoreEditor.errorHeaders')
  return undefined
}

export function MusicPanel({ api, active = true, onAddToCanvas, videoTarget, onVideoTargetHandled, onVideoProduced }: MusicPanelProps) {
  const [play, setPlay] = useState<MusicPlay>('song')
  const [tier, setTier] = useState<MusicTier>('standard')
  const [prompt, setPrompt] = useState('')
  const [lyrics, setLyrics] = useState('')
  const [instrumental, setInstrumental] = useState(false)
  const [duration, setDuration] = useState('')
  const [exactDuration, setExactDuration] = useState(true)
  const [bpm, setBpm] = useState('')
  const [keyScale, setKeyScale] = useState('')
  const [vocalLanguage, setVocalLanguage] = useState('')
  const [seed, setSeed] = useState('')
  const [coverMode, setCoverMode] = useState<'fast' | 'scored'>('fast')
  const [coverStrength, setCoverStrength] = useState('0.8')
  const [referenceAudio, setReferenceAudio] = useState<string | undefined>(undefined)
  const [referenceAudioName, setReferenceAudioName] = useState('')
  const [referenceAudioBytes, setReferenceAudioBytes] = useState<number | undefined>(undefined)
  const [abc, setAbc] = useState('')
  const [originalAbc, setOriginalAbc] = useState('')
  /**
   * The history entry this draft derives from, set by 改谱 / 改编它.
   *
   * Bound to the click and cleared as soon as the user picks another play mode:
   * it says "I continued from that one", never "this content resembles that one".
   */
  const [sourceEntryId, setSourceEntryId] = useState<string | undefined>(undefined)
  /**
   * The clip this form is scoring, kept locally after adoption.
   *
   * The parent's `videoTarget` is one-shot (returning to the music tab must not
   * drop the user back into video-bgm), but the form still needs the clip while
   * it is open — including across a "修改参数重试" of a failed task.
   */
  const [bgmTarget, setBgmTarget] = useState<MusicVideoTarget | undefined>(undefined)
  /** Which (entry, mode) pair is currently mixing, if any. Free, but not instant. */
  const [mixing, setMixing] = useState<{ entryId: string; mode: 'mix' | 'replace' } | null>(null)
  /** Mixing is local and repeatable; a failure keeps the buttons and says why. */
  const [mixError, setMixError] = useState<string | null>(null)
  const [tasks, setTasks] = useState<MusicTaskSummary[]>([])
  const [history, setHistory] = useState<MusicHistoryEntry[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [writingLyrics, setWritingLyrics] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const lyricsRef = useRef<HTMLTextAreaElement | null>(null)
  const seenTerminal = useRef(new Set<string>())
  const loadingTasks = useRef(false)

  const precisionAllowed = play === 'song' || play === 'instrumental' || (play === 'cover' && coverMode === 'fast')
  const draft = useMemo<MusicGenerateRequest>(() => {
    const durationSeconds = precisionAllowed ? numericInput(duration) : undefined
    return {
      play,
      tier: play === 'song' ? tier : undefined,
      prompt: prompt.trim(),
      // A video score carries no lyrics at all: not even an empty string, so the
      // wire payload matches what the mode means.
      ...play === 'instrumental' || play === 'video-bgm' ? {} : { lyrics },
      ...play === 'instrumental' || play === 'song' && instrumental ? { instrumental: true } : {},
      ...durationSeconds === undefined ? {} : { durationSeconds, durationMode: tier === 'master' ? 'flexible' as const : exactDuration ? 'exact' as const : 'flexible' as const },
      ...!precisionAllowed || tier === 'master' || numericInput(bpm) === undefined ? {} : { bpm: numericInput(bpm) },
      ...!precisionAllowed || tier === 'master' || keyScale.trim() === '' ? {} : { keyScale: keyScale.trim() },
      ...(precisionAllowed || play === 'score') && tier !== 'master' && vocalLanguage.trim() !== '' ? { vocalLanguage: vocalLanguage.trim() } : {},
      ...numericInput(seed) === undefined ? {} : { seed: Math.trunc(numericInput(seed) ?? 0) },
      ...play === 'cover' && referenceAudio !== undefined ? { referenceAudio } : {},
      ...play === 'cover' && referenceAudioName !== '' ? { referenceAudioName } : {},
      ...play === 'cover' ? { coverMode } : {},
      ...play === 'cover' && coverMode === 'fast' && numericInput(coverStrength) !== undefined ? { coverStrength: numericInput(coverStrength) } : {},
      ...play === 'score' ? { abc } : {},
      ...sourceEntryId === undefined ? {} : { sourceEntryId },
      ...play === 'video-bgm' && bgmTarget !== undefined ? { targetVideo: bgmTarget } : {},
    }
  }, [play, tier, prompt, lyrics, instrumental, duration, exactDuration, bpm, keyScale, vocalLanguage, seed, precisionAllowed, coverMode, coverStrength, referenceAudio, referenceAudioName, abc, sourceEntryId, bgmTarget])
  const route = useMemo(() => routeMusic(draft), [draft])
  const units = useMemo(() => lyricUnits(lyrics), [lyrics])

  const refreshHistory = useCallback(async (selectEntryId?: string): Promise<void> => {
    try {
      const entries = await api.musicHistoryList()
      setHistory(entries)
      if (selectEntryId !== undefined) setSelectedId(selectEntryId)
      else setSelectedId(current => current !== null && entries.some(entry => entry.id === current) ? current : entries[0]?.id ?? null)
    } catch {
      // History is a convenience read; task polling still carries the live state.
    }
  }, [api])

  const refreshTasks = useCallback(async (): Promise<void> => {
    if (loadingTasks.current) return
    loadingTasks.current = true
    try {
      const rows = await api.musicTaskList()
      setTasks(rows)
      const newlyCompleted = rows.find(row => row.status === 'completed' && row.resultEntryId !== undefined && !seenTerminal.current.has(row.id))
      for (const row of rows) {
        if (row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled') seenTerminal.current.add(row.id)
      }
      if (newlyCompleted?.resultEntryId !== undefined) await refreshHistory(newlyCompleted.resultEntryId)
    } catch {
      // A transient read failure must not erase the current workspace.
    } finally {
      loadingTasks.current = false
    }
  }, [api, refreshHistory])

  useEffect(() => {
    if (!active) return
    void refreshTasks()
    void refreshHistory()
  }, [active, refreshTasks, refreshHistory])

  const hasLiveTask = tasks.some(task => task.status === 'queued' || task.status === 'running')
  useEffect(() => {
    if (!active || !hasLiveTask) return
    const timer = window.setInterval(() => { void refreshTasks() }, POLL_INTERVAL_MS)
    return () => { window.clearInterval(timer) }
  }, [active, hasLiveTask, refreshTasks])

  useEffect(() => {
    if (!active || !hasLiveTask) return
    const timer = window.setInterval(() => { setNow(Date.now()) }, 1_000)
    return () => { window.clearInterval(timer) }
  }, [active, hasLiveTask])

  // Adopt the clip the canvas handed over: enter video-bgm exactly once, with a
  // form that carries no lyrics and no tier, and tell the parent it was consumed.
  useEffect(() => {
    if (videoTarget === undefined) return
    setPlay('video-bgm')
    setBgmTarget(videoTarget)
    setTier('standard')
    setLyrics('')
    setInstrumental(false)
    setAbc('')
    setOriginalAbc('')
    setSourceEntryId(undefined)
    setError(null)
    setNotice(null)
    onVideoTargetHandled?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoTarget])

  const selected = history.find(entry => entry.id === selectedId) ?? history[0]

  // One hidden <audio> drives the hero player, the karaoke lyrics and the
  // score cursor; changing the selection pauses and rewinds it (the hook's
  // own effect), and a 播放 click on a history card queues exactly one play.
  const selectedAudioUrl = selected?.audios[0]?.url
  const player = useAudioPlayer(selectedAudioUrl)
  const [autoplayId, setAutoplayId] = useState<string | null>(null)
  useEffect(() => {
    if (autoplayId !== null && selected?.id === autoplayId && selected.audios[0] !== undefined) {
      player.play()
      setAutoplayId(null)
    }
  }, [autoplayId, selected, player])
  // Score playback is the synth's own world: starting it pauses the song,
  // and starting the song stops the score — they never sound together.
  const scoreHandleRef = useRef<ScoreHandle | null>(null)
  const onScorePlaybackChange = useCallback((playing: boolean) => {
    if (playing) player.pause()
  }, [player])
  useEffect(() => {
    if (player.playing) scoreHandleRef.current?.stop()
  }, [player.playing])
  const [showAbcText, setShowAbcText] = useState(false)
  const [activeTab, setActiveTab] = useState<'lyrics' | 'score' | 'details'>('lyrics')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const historyButtonRef = useRef<HTMLButtonElement | null>(null)
  const drawerRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    setShowAbcText(false)
    setMenuOpen(false)
    setActiveTab('lyrics')
  }, [selected?.id])

  // Lyric alignment: recognized once per entry, in the background, never
  // blocking the stage. One run at a time; a second selection simply waits
  // for its own effect pass after the first finishes.
  const [timingStatus, setTimingStatus] = useState<{ available: boolean; phase?: string; completedBytes?: number; totalBytes?: number } | null>(null)
  const [aligning, setAligning] = useState(false)
  const aligningRef = useRef(false)
  const alignedRef = useRef<Set<string>>(new Set())
  const needsTiming = selected !== undefined && selected.lyrics !== undefined && selected.lyrics.trim() !== ''
    && selected.lyricTiming === undefined && selected.play !== 'instrumental' && selected.play !== 'video-bgm'
  useEffect(() => {
    if (!needsTiming) return
    let cancelled = false
    const check = async (): Promise<void> => {
      try {
        const status = await api.musicLyricsTimingStatus()
        if (!cancelled) setTimingStatus(status)
      } catch { /* the hint simply stays hidden */ }
    }
    void check()
    const interval = window.setInterval(() => { void check() }, 5000)
    return () => { cancelled = true; window.clearInterval(interval) }
  }, [needsTiming, api, selected?.id])
  useEffect(() => {
    if (!needsTiming || selected === undefined) return
    if (timingStatus?.available !== true || (timingStatus.phase !== 'ready' && timingStatus.phase !== 'standby')) return
    if (aligningRef.current || alignedRef.current.has(selected.id)) return
    const audio = selected.audios[0]
    if (audio === undefined) return
    const entryId = selected.id
    alignedRef.current.add(entryId)
    aligningRef.current = true
    setAligning(true)
    void (async () => {
      try {
        const chunks = await captureLyricChunks(audio.url)
        // Chunks overlap by two seconds; split each overlap at its midpoint so
        // repeated phrases cannot double-match the same written characters.
        const merged: { start: number; end: number; text: string; tokens: readonly { t: number; token: string }[] }[] = []
        let cutoff = 0
        for (const [index, chunk] of chunks.entries()) {
          const segments = await api.musicLyricsTranscribe(entryId, chunk)
          const ceiling = chunk.offsetSeconds + chunk.durationSeconds - 1
          const isLast = index === chunks.length - 1
          for (const segment of segments) {
            const tokens = segment.tokens.filter(token => token.t >= cutoff && (isLast || token.t < ceiling))
            if (tokens.length === 0) continue
            merged.push({ start: segment.start, end: segment.end, text: segment.text, tokens })
          }
          cutoff = ceiling
        }
        const entries = await api.musicLyricsTiming(entryId, merged)
        setHistory(entries)
      } catch {
        alignedRef.current.delete(entryId)
      } finally {
        aligningRef.current = false
        setAligning(false)
      }
    })()
  }, [needsTiming, timingStatus, selected, api])
  const shiftTiming = useCallback((delta: number) => {
    if (selected?.lyricTiming === undefined) return
    const offsetSeconds = Math.round((selected.lyricTiming.offsetSeconds + delta) * 10) / 10
    // The shift is instant locally and persists behind it; a failed save just
    // means the next load reads the previous value.
    setHistory(current => current.map(entry => entry.id === selected.id && entry.lyricTiming !== undefined
      ? { ...entry, lyricTiming: { ...entry.lyricTiming, offsetSeconds } } : entry))
    void api.musicLyricsTimingOffset(selected.id, offsetSeconds).then(entries => { setHistory(entries) }).catch(() => undefined)
  }, [selected, api])

  // The drawer takes focus while it is open and gives it back to its button.
  useEffect(() => {
    if (!drawerOpen) return
    const drawer = drawerRef.current
    const focusTarget = drawer?.querySelector<HTMLElement>('[data-history-item]') ?? drawer
    focusTarget?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDrawerOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      historyButtonRef.current?.focus()
    }
  }, [drawerOpen])

  // The 「…」 menu closes on Escape and on any click outside it.
  useEffect(() => {
    if (!menuOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    const onPointer = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || event.target.closest('[data-music-menu]') === null) setMenuOpen(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onPointer)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onPointer)
    }
  }, [menuOpen])
  /** Version facts for the selected entry: its number, its series, its parent. */
  const selectedVersion = useMemo(() => {
    if (selected === undefined) return undefined
    const root = selected.rootId ?? selected.id
    return {
      generation: selected.generation ?? 1,
      seriesCount: history.filter(entry => (entry.rootId ?? entry.id) === root).length,
      parentId: selected.parentId === undefined ? undefined : history.find(entry => entry.id === selected.parentId)?.id,
    }
  }, [history, selected])
  const liveTask = tasks.find(task => task.status === 'queued' || task.status === 'running') ?? tasks[0]
  const unsavedCompletedTask = tasks.find(task => task.status === 'completed' && task.resultAudio !== undefined && task.resultEntryId === undefined)

  const writeLyrics = async (announce = false): Promise<boolean> => {
    if (prompt.trim() === '') {
      setError(tt('music.error.needTopic'))
      return false
    }
    setWritingLyrics(true)
    setError(null)
    setNotice(null)
    try {
      const answer = await api.musicWriteLyrics({ topic: prompt.trim(), style: prompt.trim(), ...(assistantLanguage(vocalLanguage) === undefined ? {} : { language: assistantLanguage(vocalLanguage) }) })
      setLyrics(answer)
      if (announce) setNotice(tt('music.notice.lyricsReady'))
      return true
    } catch (cause) {
      setError(errorMessage(cause))
      return false
    } finally {
      setWritingLyrics(false)
    }
  }

  const chooseReferenceFile = async (file: File | undefined): Promise<void> => {
    if (file === undefined) return
    const audioLike = file.type.startsWith('audio/')
      || /\.(mp3|wav|m4a|aac|flac|ogg|opus|webm)$/i.test(file.name)
    if (!audioLike) {
      setError(tt('music.cover.errorAudioType'))
      return
    }
    if (file.size > COVER_REFERENCE_MAX_BYTES) {
      setError(tt('music.cover.errorTooLarge'))
      return
    }
    try {
      setReferenceAudio(await blobToDataUrl(file))
      setReferenceAudioName(file.name)
      setReferenceAudioBytes(file.size)
      setError(null)
    } catch {
      setError(tt('music.cover.errorRead'))
    }
  }

  const useEntryAsReference = async (entry: MusicHistoryEntry): Promise<void> => {
    const audio = entry.audios[0]
    if (audio === undefined) return
    setError(null)
    try {
      const response = await fetch(audio.url)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const blob = await response.blob()
      if (blob.size > COVER_REFERENCE_MAX_BYTES) {
        setError(tt('music.cover.errorTooLarge'))
        return
      }
      setReferenceAudio(await blobToDataUrl(blob))
      setReferenceAudioName(`${entry.title}.${audio.mime.includes('wav') ? 'wav' : 'mp3'}`)
      setReferenceAudioBytes(blob.size)
      setPlay('cover')
      setSourceEntryId(entry.id)
      if (prompt.trim() === '') setPrompt(tt('music.cover.defaultPrompt'))
    } catch {
      setError(tt('music.cover.errorRead'))
    }
  }

  const loadScoreForEditing = (entry: MusicHistoryEntry): void => {
    if (entry.scoreAbc === undefined) return
    setPlay('score')
    setTier('standard')
    setSourceEntryId(entry.id)
    setAbc(entry.scoreAbc)
    setOriginalAbc(entry.scoreAbc)
    setPrompt(entry.prompt)
    setLyrics(entry.lyrics ?? '')
    setVocalLanguage(normalizeVocalLanguage(entry.vocalLanguage ?? ''))
    setSeed(entry.seed === undefined ? '' : String(entry.seed))
    setError(null)
    setNotice(tt('music.scoreEditor.loaded'))
  }

  const checkScore = (): void => {
    const problem = validateAbcText(abc)
    if (problem !== undefined) {
      setError(problem)
      setNotice(null)
    } else {
      setError(null)
      setNotice(tt('music.scoreEditor.valid'))
    }
  }

  const insertSegment = (tag: string): void => {
    const area = lyricsRef.current
    const insertion = `[${tag}]\n`
    if (area === null) {
      setLyrics(current => `${current}${current === '' || current.endsWith('\n') ? '' : '\n'}${insertion}`)
      return
    }
    const start = area.selectionStart ?? lyrics.length
    const end = area.selectionEnd ?? start
    const before = lyrics.slice(0, start)
    const after = lyrics.slice(end)
    const prefix = before === '' || before.endsWith('\n') ? '' : '\n'
    const next = `${before}${prefix}${insertion}${after.startsWith('\n') || after === '' ? '' : '\n'}${after}`
    const caret = start + prefix.length + insertion.length
    setLyrics(next)
    window.requestAnimationFrame(() => {
      const target = lyricsRef.current
      if (target === null) return
      target.focus()
      target.setSelectionRange(caret, caret)
    })
  }

  const submit = async (): Promise<void> => {
    if (prompt.trim() === '') {
      setError(tt('music.error.needPrompt'))
      return
    }
    if (play === 'cover' && referenceAudio === undefined) {
      setError(tt('music.cover.errorMissing'))
      return
    }
    if (play === 'score') {
      const problem = validateAbcText(abc)
      if (problem !== undefined) {
        setError(problem)
        return
      }
    }
    if (play === 'video-bgm' && bgmTarget === undefined) {
      // Without a clip there is no length to write to, and the host would refuse
      // it after the click. Say so before the form looks submittable.
      setError(tt('music.error.needVideoTarget'))
      return
    }
    if (play === 'song' && tier === 'master' && lyrics.trim() === '') {
      // The master route cannot accept an empty lyric sheet. Rather than turning
      // a routing constraint into a dead-end error, draft the lyrics first and
      // stop before payment so the user can read and edit them.
      await writeLyrics(true)
      return
    }
    setBusy(true)
    setError(null)
    try {
      await api.musicTaskSubmit(draft)
      await refreshTasks()
    } catch (cause) {
      // A refused video score never reached the engine, and the user must be able
      // to tell that from a failed render of something they paid for.
      const message = errorMessage(cause)
      setError(message)
    } finally {
      setBusy(false)
    }
  }

  const cancelTask = async (id: string): Promise<void> => {
    try { await api.musicTaskCancel(id); await refreshTasks() } catch (cause) { setError(errorMessage(cause)) }
  }
  const retryTask = async (id: string, alternate = false): Promise<void> => {
    try { await api.musicTaskRetry(id, alternate); await refreshTasks() } catch (cause) { setError(errorMessage(cause)) }
  }
  const editTaskParams = (task: MusicTaskSummary): void => {
    const request = task.request
    setPlay(request.play)
    setTier(request.tier ?? 'standard')
    setPrompt(request.prompt)
    setLyrics(request.lyrics ?? '')
    setInstrumental(request.instrumental === true)
    setDuration(request.durationSeconds === undefined ? '' : String(request.durationSeconds))
    setExactDuration(request.durationMode !== 'flexible')
    setBpm(request.bpm === undefined ? '' : String(request.bpm))
    setKeyScale(request.keyScale ?? '')
    setVocalLanguage(normalizeVocalLanguage(request.vocalLanguage ?? ''))
    setSeed(request.seed === undefined ? '' : String(request.seed))
    setCoverMode(request.coverMode ?? 'fast')
    setCoverStrength(request.coverStrength === undefined ? '0.8' : String(request.coverStrength))
    setReferenceAudio(request.referenceAudio)
    setReferenceAudioName(request.referenceAudioName ?? '')
    setReferenceAudioBytes(undefined)
    setAbc(request.abc ?? '')
    setOriginalAbc(request.abc ?? '')
    setSourceEntryId(request.sourceEntryId)
    setBgmTarget(request.targetVideo)
    setError(null)
  }
  const downloadAudio = async (url: string | undefined, title: string): Promise<void> => {
    if (url === undefined) return
    try {
      const response = await fetch(url)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const blob = await response.blob()
      const objectUrl = URL.createObjectURL(blob)
      const name = audioDownloadName(title, blob.type || 'audio/mpeg')
      const native = nativeFileSaver()
      try {
        if (native !== undefined) {
          await native.save({ url: objectUrl, name, mediaType: blob.type || 'audio/mpeg', mode: 'download' })
        } else {
          const anchor = document.createElement('a')
          anchor.href = objectUrl
          anchor.download = name
          anchor.click()
        }
      } finally {
        window.setTimeout(() => { URL.revokeObjectURL(objectUrl) }, 60_000)
      }
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const removeEntry = async (id: string): Promise<void> => {
    try { setHistory(await api.musicHistoryRemove(id)) } catch (cause) { setError(errorMessage(cause)) }
  }
  /**
   * Mix one score onto the clip it was written for.
   *
   * Free and local, so the buttons stay usable afterwards — the user may well
   * want to hear both modes. A failure never implies paying again: the score is
   * already in history, and the message says so.
   */
  const mixScore = async (entry: MusicHistoryEntry, mode: 'mix' | 'replace'): Promise<void> => {
    if (entry.targetVideo === undefined) return
    setMixing({ entryId: entry.id, mode })
    setMixError(null)
    setNotice(null)
    try {
      const result = await api.musicMixVideo(entry.id, mode)
      setNotice(tt('music.mix.done'))
      onVideoProduced?.({
        url: result.video.url,
        mime: result.video.mime,
        ...result.video.duration === undefined ? {} : { duration: result.video.duration },
        ...entry.targetVideo.canvasId === undefined ? {} : { canvasId: entry.targetVideo.canvasId },
        ...entry.targetVideo.title === undefined ? {} : { title: entry.targetVideo.title },
      })
    } catch (cause) {
      setMixError(errorMessage(cause))
    } finally {
      setMixing(null)
    }
  }

  const clearHistory = async (): Promise<void> => {
    if (!window.confirm(tt('music.confirm.clear'))) return
    try { setHistory(await api.musicHistoryClear()); setSelectedId(null) } catch (cause) { setError(errorMessage(cause)) }
  }

  const hasVideoTarget = bgmTarget !== undefined || play === 'video-bgm'
  const modes = [
    { id: 'song', name: tt('music.mode.song'), hint: tt('music.mode.songHint'), enabled: true },
    { id: 'instrumental', name: tt('music.mode.instrumental'), hint: tt('music.mode.instrumentalHint'), enabled: true },
    { id: 'cover', name: tt('music.mode.cover'), hint: tt('music.mode.coverHint'), enabled: true },
    { id: 'score', name: tt('music.mode.score'), hint: tt('music.mode.scoreHint'), enabled: true },
    // Discoverable, but it cannot be entered with an empty form: a score needs
    // the clip whose length it is written to. The hint says where it starts.
    { id: 'video-bgm', name: tt('music.mode.videoBgm'), hint: tt('music.mode.videoBgmHint'), enabled: hasVideoTarget },
  ]

  return (
    <div className={css.workspace} data-music-workspace="">
      <nav className={css.modeRail} aria-label={tt('music.nav')}> 
        <h2 className={css.railTitle}>{tt('music.nav')}</h2>
        {modes.map(mode => (
          <button key={mode.id} type="button" className={css.modeButton} data-active={mode.id === play ? 'true' : undefined} disabled={!mode.enabled} title={mode.enabled ? mode.hint : mode.id === 'video-bgm' ? tt('music.mode.videoBgmNeedsVideo') : tt('music.mode.coming')} onClick={() => { if (mode.enabled) { setPlay(mode.id as MusicPlay); setSourceEntryId(undefined); if (mode.id !== 'video-bgm') setBgmTarget(undefined); if (mode.id !== 'song') setTier('standard') } }}>
            <span className={css.modeName}>{mode.name}</span>
            <span className={css.modeHint}>{mode.hint}</span>
          </button>
        ))}
      </nav>

      <section className={css.composer} aria-label={tt('music.composer')}>
        <div className={css.composerScroll}>
          <div className={css.titleBlock}>
            <h2 className={css.title}>{playTitle(play)}</h2>
            <p className={css.subtitle}>{playSubtitle(play)}</p>
          </div>

          {play === 'video-bgm' ? (
            <div className={css.field} data-video-bgm-source="">
              <div className={css.label}>{tt('music.video.source')}</div>
              {bgmTarget === undefined ? (
                <div className={css.hint}>{tt('music.mode.videoBgmNeedsVideo')}</div>
              ) : (
                <>
                  <div className={css.referenceSummary} data-ready="true">
                    {bgmTarget.title ?? tt('music.video.source')}
                    {' · '}
                    {bgmTarget.durationSeconds === undefined
                      ? tt('music.video.durationUnknown')
                      : tt('music.video.duration', { seconds: Math.round(bgmTarget.durationSeconds * 10) / 10 })}
                  </div>
                  <div className={css.hint}>{tt('music.video.localOnly')}</div>
                  {bgmTarget.durationSeconds !== undefined && bgmTarget.durationSeconds < 5 ? (
                    <div className={css.hint}>{tt('music.video.shortHint', { min: 5 })}</div>
                  ) : null}
                </>
              )}
            </div>
          ) : null}

          <div className={css.field}>
            <div className={css.labelRow}><label className={css.label} htmlFor="music-prompt">{tt('music.prompt.label')}</label></div>
            <textarea id="music-prompt" className={`${css.textarea} ${css.promptBox}`} value={prompt} onChange={event => { setPrompt(event.target.value) }} placeholder={promptPlaceholder(play)} />
          </div>

          {play === 'cover' ? (
            <>
              <div className={css.field}>
                <div className={css.labelRow}><label className={css.label} htmlFor="music-reference">{tt('music.cover.referenceLabel')}</label></div>
                <input id="music-reference" className={css.input} type="file" accept="audio/*" onChange={event => { void chooseReferenceFile(event.target.files?.[0]); event.currentTarget.value = '' }} />
                <div className={css.referenceSummary} data-ready={referenceAudio !== undefined ? 'true' : undefined}>
                  {referenceAudio !== undefined ? tt('music.cover.referenceReady', { name: referenceAudioName || tt('music.cover.referenceUntitled'), size: referenceAudioBytes === undefined ? '' : ` ${(referenceAudioBytes / 1024 / 1024).toFixed(1)}MB` }) : tt('music.cover.referenceHint')}
                </div>
                <div className={css.hint}>{tt('music.cover.historyHint')}</div>
              </div>
              <div className={css.field}>
                <div className={css.label}>{tt('music.cover.modeLabel')}</div>
                <div className={css.tierGrid} role="radiogroup" aria-label={tt('music.cover.modeLabel')}>
                  <button type="button" className={css.tierCard} data-active={coverMode === 'fast' ? 'true' : undefined} onClick={() => { setCoverMode('fast') }}>
                    <span className={css.tierName}><span>{tt('music.cover.fast')}</span></span>
                    <span className={css.tierHint}>{tt('music.cover.fastHint')}</span>
                  </button>
                  <button type="button" className={css.tierCard} data-active={coverMode === 'scored' ? 'true' : undefined} onClick={() => { setCoverMode('scored') }}>
                    <span className={css.tierName}><span>{tt('music.cover.scored')}</span></span>
                    <span className={css.tierHint}>{tt('music.cover.scoredHint')}</span>
                  </button>
                </div>
              </div>
              {coverMode === 'fast' ? (
                <div className={css.field}>
                  <div className={css.labelRow}>
                    <label className={css.label} htmlFor="music-cover-strength">{tt('music.cover.strength')}</label>
                    <span className={css.units}>{coverStrength || '0.8'}</span>
                  </div>
                  <input id="music-cover-strength" type="range" min="0" max="1" step="0.05" value={coverStrength} onChange={event => { setCoverStrength(event.target.value) }} />
                  <div className={css.hint}>{tt('music.cover.strengthHint')}</div>
                </div>
              ) : null}
            </>
          ) : null}

          {play === 'score' ? (
            <div className={css.field}>
              <div className={css.labelRow}>
                <label className={css.label} htmlFor="music-abc">{tt('music.scoreEditor.label')}</label>
                <span className={css.detailActions}>
                  <button type="button" className={css.linkButton} onClick={checkScore}>{tt('music.scoreEditor.validate')}</button>
                  <button type="button" className={css.linkButton} disabled={originalAbc === '' || abc === originalAbc} onClick={() => { setAbc(originalAbc); setNotice(tt('music.scoreEditor.restored')) }}>{tt('music.scoreEditor.restore')}</button>
                </span>
              </div>
              <textarea id="music-abc" className={`${css.textarea} ${css.scoreBox}`} value={abc} onChange={event => { setAbc(event.target.value) }} placeholder={tt('music.scoreEditor.placeholder')} spellCheck={false} />
              <div className={css.lyricsMeta}>
                <span className={css.hint}>{tt('music.scoreEditor.hint')}</span>
                <span className={css.units} data-over={abc.length > YUE2_ABC_MAX_CHARS ? 'true' : undefined}>{tt('music.scoreEditor.units', { count: abc.length, max: YUE2_ABC_MAX_CHARS })}</span>
              </div>
            </div>
          ) : null}

          {play === 'song' || play === 'cover' || play === 'score' ? (
          <div className={css.field}>
            <div className={css.labelRow}>
              <label className={css.label} htmlFor="music-lyrics">{tt('music.lyrics.label')}</label>
              <button type="button" className={css.linkButton} disabled={writingLyrics} onClick={() => { void writeLyrics() }}>{writingLyrics ? tt('music.lyrics.writing') : tt('music.lyrics.write')}</button>
            </div>
            <textarea id="music-lyrics" ref={lyricsRef} className={`${css.textarea} ${css.lyricsBox}`} value={lyrics} onChange={event => { setLyrics(event.target.value) }} placeholder={tt('music.lyrics.placeholder')} />
            <div className={css.segmentRow} aria-label={tt('music.lyrics.segments')}>
              {LYRIC_SEGMENTS.map(tag => <button key={tag} type="button" className={css.segmentChip} onClick={() => { insertSegment(tag) }}>[{tag}]</button>)}
            </div>
            <div className={css.lyricsMeta}>
              <span className={css.hint}>{tt('music.lyrics.hint')}</span>
              {lyrics.trim() === '' ? null : <span className={css.units} data-over={route.model === 'music2' && units > MUSIC2_LYRIC_UNITS_MAX ? 'true' : undefined}>{tt('music.lyrics.units', { count: units, max: MUSIC2_LYRIC_UNITS_MAX })}</span>}
            </div>
            {route.model === 'music2' && units > MUSIC2_LYRIC_UNITS_MAX ? <div className={css.warning}>{tt('music.lyrics.tooLong', { max: MUSIC2_LYRIC_UNITS_MAX })}</div> : null}
          </div>
          ) : null}

          {play !== 'instrumental' ? (
          <div className={css.field}>
            <div className={css.label}>{tt('music.tier.label')}</div>
            <div className={css.tierGrid} role="radiogroup" aria-label={tt('music.tier.label')}>
              <button type="button" className={css.tierCard} data-active={tier === 'standard' ? 'true' : undefined} onClick={() => { setTier('standard') }}>
                <span className={css.tierName}><span>{tt('music.tier.standard')}</span></span>
                <span className={css.tierHint}>{tt('music.tier.standardHint')}</span>
              </button>
              <button type="button" className={css.tierCard} data-active={tier === 'master' ? 'true' : undefined} onClick={() => { setTier('master'); setInstrumental(false) }}>
                <span className={css.tierName}><span>{tt('music.tier.master')}</span></span>
                <span className={css.tierHint}>{tt('music.tier.masterHint')}</span>
              </button>
            </div>
          </div>
          ) : null}

          {play !== 'instrumental' ? (
          <label className={css.checkRow}>
            <input type="checkbox" checked={instrumental} disabled={tier === 'master'} onChange={event => { setInstrumental(event.target.checked) }} />
            <span>{tt('music.instrumental')}</span>
          </label>
          ) : null}

          <details className={css.advanced}>
            <summary>{tt('music.advanced')}</summary>
            <div className={css.advancedGrid}>
              {precisionAllowed ? (
                <>
                  <div className={css.field}>
                    <label className={css.label}>{tt('music.duration')}</label>
                    <input className={css.input} inputMode="decimal" value={duration} onChange={event => { setDuration(event.target.value) }} placeholder="30" />
                  </div>
                  <div className={css.field}>
                    <label className={css.label}>{tt('music.bpm')}</label>
                    <input className={css.input} inputMode="numeric" value={bpm} disabled={tier === 'master'} onChange={event => { setBpm(event.target.value) }} placeholder="120" />
                  </div>
                  <div className={css.field}>
                    <label className={css.label}>{tt('music.key')}</label>
                    <input className={css.input} value={keyScale} disabled={tier === 'master'} onChange={event => { setKeyScale(event.target.value) }} placeholder="C major" />
                  </div>
                  <div className={css.field}>
                    <label className={css.label}>{tt('music.language')}</label>
                    <select className={css.input} value={vocalLanguage} disabled={tier === 'master'} onChange={event => { setVocalLanguage(event.target.value) }}>
                      <option value="">{tt('music.language.auto')}</option>
                      {VOCAL_LANGUAGES.map(language => <option key={language.value} value={language.value}>{language.label}</option>)}
                    </select>
                  </div>
                </>
              ) : null}
              <div className={css.field}>
                <label className={css.label}>{tt('music.seed')}</label>
                <input className={css.input} inputMode="numeric" value={seed} onChange={event => { setSeed(event.target.value) }} placeholder={tt('music.seedPlaceholder')} />
              </div>
            </div>
            {precisionAllowed && duration.trim() !== '' && tier !== 'master' ? (
              <label className={`${css.checkRow} ${css.spacedTop}`}>
                <input type="checkbox" checked={exactDuration} onChange={event => { setExactDuration(event.target.checked) }} />
                <span>{tt('music.durationExact')}</span>
              </label>
            ) : null}
            <div className={`${css.hint} ${css.hintSpaced}`}>{precisionAllowed ? (tier === 'master' ? tt('music.masterAdvancedHint') : tt('music.advancedHint')) : tt('music.advancedHiddenHint')}</div>
          </details>

          {notice !== null ? <div className={css.notice} role="status">{notice}</div> : null}
          {error !== null ? <div className={css.error} role="alert">{error}</div> : null}
        </div>
        <footer className={css.composerFooter}>
          <button type="button" className={css.submit} disabled={busy || prompt.trim() === ''} onClick={() => { void submit() }}>
            {busy ? tt('music.submitting') : submitLabel(play)}
          </button>
        </footer>
      </section>

      <section className={css.stage} aria-label={tt('music.results')}>
        <div className={css.stageColumn}>
          <div className={css.stageHeader}>
            <div className={css.stageHeading}>
              {selected !== undefined ? (
                <>
                  <h2 className={css.stageTitle}>{selected.title}</h2>
                  <div className={css.stageMeta}>
                    <span>{formatTime(selected.createdAt)}</span>
                    {selected.tier !== undefined ? <span>{selected.tier === 'master' ? tt('music.tier.master') : tt('music.tier.standard')}</span> : null}
                    {selected.scoreAbc !== undefined ? <span>{tt('music.hasScore')}</span> : null}
                  </div>
                </>
              ) : (
                <h2 className={css.stageTitle}>{tt('music.results')}</h2>
              )}
            </div>
            <button
              type="button"
              ref={historyButtonRef}
              className={css.smallButton}
              data-history-open=""
              onClick={() => { setDrawerOpen(true) }}
            >
              {tt('music.history.open', { count: history.length })}
            </button>
          </div>

          {liveTask !== undefined && (liveTask.status === 'queued' || liveTask.status === 'running' || liveTask.status === 'failed') ? (
            <div className={css.taskBanner} data-task-banner="">
              <div className={css.taskTop}>
                <span className={css.taskTitle}>{tt('music.task.title')}</span>
                <span className={css.taskStatus}>{statusLabel(liveTask.status)}</span>
                <span className={css.taskMetaInline}>{liveTask.status === 'queued' ? tt('music.stage.queued') : liveTask.status === 'running' ? tt('music.stage.polling') : tt('music.stage.finished')}{' · '}{tt('music.elapsed', { seconds: elapsedSeconds(liveTask, now) })}</span>
              </div>
              {liveTask.status === 'failed' ? <div className={`${css.error} ${css.spacedTop}`}>{liveTask.error ?? tt('music.status.failed')}</div> : <div className={css.progressTrack}><div className={css.progressBar} /></div>}
              <div className={css.taskActions}>
                {liveTask.status === 'queued' || liveTask.status === 'running' ? <button type="button" className={css.smallButton} onClick={() => { void cancelTask(liveTask.id) }}>{tt('music.cancel')}</button> : null}
                {liveTask.status === 'failed' ? <button type="button" className={css.smallButton} onClick={() => { void retryTask(liveTask.id) }}>{tt('music.retry')}</button> : null}
                {liveTask.status === 'failed' ? <button type="button" className={css.smallButton} onClick={() => { editTaskParams(liveTask) }}>{tt('music.editParams')}</button> : null}
                {liveTask.status === 'failed' ? (() => {
                  const alternate = alternateMusicRequest(liveTask.request)
                  if (alternate === undefined) return null
                  return <button type="button" className={css.smallButton} onClick={() => {
                    if (window.confirm(tt('music.confirm.alternate'))) void retryTask(liveTask.id, true)
                  }}>{tt('music.retryAlternate')}</button>
                })() : null}
              </div>
            </div>
          ) : null}

          {unsavedCompletedTask !== undefined ? (
            <div className={css.taskBanner} data-unsaved="true">
              <div className={css.taskTop}>
                <span className={css.taskTitle}>{tt('music.task.unsavedTitle')}</span>
                <span className={css.taskStatus}>{statusLabel(unsavedCompletedTask.status)}</span>
              </div>
              <div className={`${css.warning} ${css.spacedTop}`}>{tt('music.task.unsavedHint')}{unsavedCompletedTask.resultHistoryError === undefined ? '' : ` ${unsavedCompletedTask.resultHistoryError}`}</div>
              <InlinePlayer src={unsavedCompletedTask.resultAudio?.url} compact />
              <div className={css.taskActions}>
                <button type="button" className={css.smallButton} onClick={() => { void downloadAudio(unsavedCompletedTask.resultAudio?.url, tt('music.task.unsavedTitle')) }}>{tt('music.download')}</button>
              </div>
            </div>
          ) : null}

          {selected !== undefined ? (
            <>
              <div className={css.hero} data-playing={player.playing ? 'true' : undefined}>
                {selected.audios[0] !== undefined ? (
                  <>
                    <audio key={player.analyzable ? 'analyzed' : 'direct'} ref={player.audioRef} preload="metadata" src={selected.audios[0].url} style={{ display: 'none' }} />
                    <div className={css.heroDisc} aria-hidden="true" />
                    <div className={css.heroMain}>
                      <div className={css.heroPlayer}><PlayerBar player={player} /></div>
                    </div>
                  </>
                ) : null}
                <div className={css.heroActions}>
                  {selected.audios[0] !== undefined ? (
                    <button
                      type="button"
                      className={css.iconButton}
                      aria-label={tt('music.download')}
                      title={tt('music.download')}
                      onClick={() => { void downloadAudio(selected.audios[0]?.url, selected.title) }}
                    ><Download size={16} /></button>
                  ) : null}
                  {onAddToCanvas !== undefined && selected.audios[0] !== undefined ? (
                    <button
                      type="button"
                      className={css.iconButton}
                      aria-label={tt('music.canvas.add')}
                      title={tt('music.canvas.add')}
                      onClick={() => { onAddToCanvas(selected.id) }}
                    ><ImagePlus size={16} /></button>
                  ) : null}
                  <div className={css.menuWrap} data-music-menu="">
                    <button
                      type="button"
                      className={css.iconButton}
                      aria-label={tt('music.menu.more')}
                      title={tt('music.menu.more')}
                      aria-haspopup="menu"
                      aria-expanded={menuOpen}
                      data-music-more=""
                      onClick={() => { setMenuOpen(current => !current) }}
                    ><MoreHorizontal size={16} /></button>
                    {menuOpen ? (
                      <div className={css.menuList} role="menu">
                        {selected.audios[0] !== undefined ? (
                          <button type="button" role="menuitem" className={css.menuItem} onClick={() => { setMenuOpen(false); void useEntryAsReference(selected) }}>{tt('music.cover.useEntry')}</button>
                        ) : null}
                        {selected.scoreAbc !== undefined ? (
                          <button type="button" role="menuitem" className={css.menuItem} onClick={() => { setMenuOpen(false); loadScoreForEditing(selected) }}>{tt('music.scoreEdit')}</button>
                        ) : null}
                        {selected.scoreAbc !== undefined ? (
                          <a
                            role="menuitem"
                            className={css.menuItem}
                            href={`data:text/plain;charset=utf-8,${encodeURIComponent(selected.scoreAbc)}`}
                            download={`${selected.title || 'music-score'}.abc`}
                            onClick={() => { setMenuOpen(false) }}
                          >{tt('music.scoreDownload')}</a>
                        ) : null}
                        <button type="button" role="menuitem" className={css.menuItemDanger} onClick={() => {
                          setMenuOpen(false)
                          if (window.confirm(tt('music.confirm.deleteEntry'))) void removeEntry(selected.id)
                        }}>{tt('music.delete')}</button>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
              {selectedVersion === undefined ? null : (
                <div className={`${css.historyMeta} ${css.hintSpaced}`}>
                  <span>{tt('music.version.label', { n: selectedVersion.generation })}</span>
                  {selectedVersion.seriesCount > 1 ? <span>{tt('music.version.series', { count: selectedVersion.seriesCount })}</span> : null}
                  {selectedVersion.parentId === undefined ? null : (
                    <button type="button" className={css.smallButton} onClick={() => { setSelectedId(selectedVersion.parentId ?? null) }}>{tt('music.version.previous')}</button>
                  )}
                </div>
              )}
              {selected.targetVideo === undefined ? null : (
                <div className={css.field} data-music-mix="">
                  <div className={css.label}>{tt('music.video.source')}</div>
                  <div className={css.hint}>
                    {selected.targetVideo.title ?? ''}
                    {selected.targetVideo.durationSeconds === undefined ? '' : ` · ${tt('music.video.duration', { seconds: Math.round(selected.targetVideo.durationSeconds * 10) / 10 })}`}
                  </div>
                  {selected.audios[0] === undefined ? (
                    <div className={css.warning}>{tt('music.mix.unavailable')}</div>
                  ) : (
                    <div className={css.historyActions}>
                      {(['mix', 'replace'] as const).map(mode => {
                        const entryBusy = mixing?.entryId === selected.id
                        const thisBusy = entryBusy && mixing?.mode === mode
                        return (
                          <button
                            key={mode}
                            type="button"
                            className={css.smallButton}
                            disabled={entryBusy}
                            onClick={() => { void mixScore(selected, mode) }}
                          >
                            {thisBusy
                              ? tt('music.mix.mixing')
                              : mode === 'mix' ? tt('music.mix.mix') : tt('music.mix.replace')}
                          </button>
                        )
                      })}
                    </div>
                  )}
                  {mixError === null ? null : (
                    <div className={`${css.error} ${css.hintSpaced}`}>
                      {tt('music.mix.failed')}：{mixError}
                      {' '}
                      <button type="button" className={css.linkButton} onClick={() => { setMixError(null) }}>{tt('music.mix.retry')}</button>
                    </div>
                  )}
                </div>
              )}
              {(() => {
                const tabs: Array<{ id: 'lyrics' | 'score' | 'details'; label: string }> = []
                if (selected.lyrics !== undefined) tabs.push({ id: 'lyrics', label: tt('music.lyrics.detail') })
                if (selected.scoreAbc !== undefined) tabs.push({ id: 'score', label: tt('music.tab.score') })
                tabs.push({ id: 'details', label: tt('music.details') })
                const shown = tabs.some(tab => tab.id === activeTab) ? activeTab : tabs[0]?.id ?? 'details'
                const pick = (id: 'lyrics' | 'score' | 'details') => { setActiveTab(id) }
                return (
                  <div className={css.tabArea}>
                    <div className={css.tabList} role="tablist" aria-label={tt('music.results')}>
                      {tabs.map((tab, index) => (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          id={`music-tab-${tab.id}`}
                          data-music-tab={tab.id}
                          aria-selected={shown === tab.id}
                          aria-controls={`music-tabpanel-${tab.id}`}
                          tabIndex={tabIndexFor(shown === tab.id)}
                          className={shown === tab.id ? `${css.tab} ${css.tabActive}` : css.tab}
                          onKeyDown={event => {
                            onTablistKeyDown(event, {
                              count: tabs.length,
                              index,
                              select: next => { const target = tabs[next]; if (target !== undefined) pick(target.id) },
                            })
                          }}
                          onClick={() => { pick(tab.id) }}
                        >{tab.label}</button>
                      ))}
                    </div>
                    {shown === 'lyrics' && selected.lyrics !== undefined ? (
                      <div role="tabpanel" id="music-tabpanel-lyrics" aria-labelledby="music-tab-lyrics" className={css.tabPanel} data-music-tabpanel="">
                        <LyricsPanel
                          lyrics={selected.lyrics}
                          timing={selected.lyricTiming}
                          currentTime={player.currentTime}
                          onSeek={player.seek}
                        />
                        {selected.lyricTiming !== undefined && selected.lyricTiming.lines.length > 0 ? (
                          <div className={css.lyricTimingRow} data-lyric-timing-controls="">
                            <button type="button" className={css.lyricTimingButton} onClick={() => { shiftTiming(-0.5) }}>{tt('music.lyrics.earlier')}</button>
                            <button type="button" className={css.lyricTimingButton} onClick={() => { shiftTiming(0.5) }}>{tt('music.lyrics.later')}</button>
                          </div>
                        ) : aligning ? (
                          <div className={css.lyricTimingRow} data-lyric-aligning="">{tt('music.lyrics.aligning')}</div>
                        ) : needsTiming && timingStatus?.available === true && timingStatus.phase === 'downloading' ? (
                          <div className={css.lyricTimingRow} data-lyric-status="">
                            {tt('music.lyrics.modelDownloading', { percent: timingStatus.totalBytes !== undefined && timingStatus.totalBytes > 0
                              ? Math.floor(100 * (timingStatus.completedBytes ?? 0) / timingStatus.totalBytes) : 0 })}
                          </div>
                        ) : needsTiming && timingStatus !== null && (timingStatus.available !== true || (timingStatus.phase !== 'ready' && timingStatus.phase !== 'standby')) ? (
                          <div className={css.lyricTimingRow} data-lyric-status="">{tt('music.lyrics.modelNotReady')}</div>
                        ) : null}
                      </div>
                    ) : null}
                    {shown === 'score' && selected.scoreAbc !== undefined ? (
                      <div role="tabpanel" id="music-tabpanel-score" aria-labelledby="music-tab-score" className={css.tabPanel} data-music-tabpanel="">
                        <MusicScoreView
                          abc={selected.scoreAbc}
                          showAbcText={showAbcText}
                          onToggleAbcText={() => { setShowAbcText(current => !current) }}
                          onEditScore={() => { loadScoreForEditing(selected) }}
                          downloadHref={`data:text/plain;charset=utf-8,${encodeURIComponent(selected.scoreAbc)}`}
                          downloadName={`${selected.title || 'music-score'}.abc`}
                          scoreRef={scoreHandleRef}
                          onPlaybackChange={onScorePlaybackChange}
                        />
                      </div>
                    ) : null}
                    {shown === 'details' ? (
                      <div role="tabpanel" id="music-tabpanel-details" aria-labelledby="music-tab-details" className={css.tabPanel} data-music-tabpanel="">
                        <pre className={css.detailsPre}>{JSON.stringify({
                          play: selected.play,
                          prompt: selected.prompt,
                          lyrics: selected.lyrics,
                          instrumental: selected.instrumental,
                          durationSeconds: selected.durationSeconds,
                          bpm: selected.bpm,
                          keyScale: selected.keyScale,
                          vocalLanguage: selected.vocalLanguage,
                          seed: selected.seed,
                          referenceAudioName: selected.referenceAudioName,
                          coverMode: selected.coverMode,
                          coverStrength: selected.coverStrength,
                          tier: selected.tier,
                          route: selected.model,
                          upstreamTaskId: selected.upstreamTaskId,
                        }, null, 2)}</pre>
                      </div>
                    ) : null}
                  </div>
                )
              })()}
            </>
          ) : (
            <div className={`${css.hero} ${css.emptyHero}`}>
              <div className={css.emptyIcon}>♪</div>
              <h2 className={css.heroTitle}>{tt('music.empty.title')}</h2>
              <div className={css.emptyText}>{tt('music.empty.hint')}</div>
            </div>
          )}
        </div>

        {drawerOpen ? (
          <>
            <div className={css.drawerScrim} data-drawer-scrim="" onClick={() => { setDrawerOpen(false) }} />
            <div className={css.drawer} data-history-drawer="" ref={drawerRef} role="dialog" aria-modal="true" aria-label={tt('music.history')} tabIndex={-1}>
              <div className={css.historyHeader}>
                <div><h3 className={css.historyTitle}>{tt('music.history')}</h3><span className={css.historyCount}>{tt('music.historyCount', { count: history.length })}</span></div>
                <button type="button" className={css.smallButton} data-drawer-close="" onClick={() => { setDrawerOpen(false) }}>{tt('music.drawer.close')}</button>
              </div>
              <div className={css.historyList}>
                {history.length === 0 ? <div className={css.historyEmpty}>{tt('music.historyEmpty')}</div> : history.map(entry => (
                  <article key={entry.id} className={css.historyCard} data-selected={selected?.id === entry.id ? 'true' : undefined}>
                    <button
                      type="button"
                      className={css.historyName}
                      data-history-item=""
                      onClick={() => { setSelectedId(entry.id); setDrawerOpen(false) }}
                    >{entry.title}</button>
                    <div className={css.historyMeta}>
                      <span>{formatTime(entry.createdAt)}</span>
                      {entry.scoreAbc === undefined ? null : <span>{tt('music.hasScore')}</span>}
                      {(entry.generation ?? 1) > 1 ? <span>v{entry.generation}</span> : null}
                    </div>
                    <div className={css.historyActions}>
                      {entry.audios[0] !== undefined ? <button type="button" className={css.smallButton} data-history-play="" onClick={() => { setSelectedId(entry.id); setAutoplayId(entry.id); setDrawerOpen(false) }}>{tt('music.player.play')}</button> : null}
                    </div>
                  </article>
                ))}
              </div>
              {history.length > 0 ? (
                <div className={css.drawerFooter}>
                  <button type="button" className={css.smallButton} onClick={() => { void clearHistory() }}>{tt('music.clear')}</button>
                </div>
              ) : null}
            </div>
          </>
        ) : null}
      </section>
    </div>
  )
}
