/**
 * Voice workbench: offline dubbing, voice design, cloning, multi-role drama,
 * and the reusable voice library.
 *
 * The panel names model behaviour explicitly, but never hides the two engine
 * ids behind a routing abstraction: tts2 and tts3 have genuinely different
 * creation workflows and the user is expected to combine them.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ImageGenApi } from './api.ts'
import { errorMessage, tt } from './helpers.ts'
import type { MusicHistoryEntry, MusicVideoTarget, SpeechGenerateRequest, SpeechHistoryEntry, SpeechModel, SpeechTaskSummary, VideoHistoryEntry, VoiceDramaLine, VoiceDramaProject, VoiceRecord } from '../protocol.ts'
import { parseVoiceScript, parseVoiceSrt } from '../speech-text.ts'
import { MediaSlot, type MediaSlotValue } from './MediaSlot.tsx'
import css from './music-panel.module.css'

const POLL_INTERVAL_MS = 4_000
const QUICK_CHIPS = ['voice.design.chip.youngFemale', 'voice.design.chip.matureMale', 'voice.design.chip.warmNarrator', 'voice.design.chip.energeticChild', 'voice.design.chip.calmDocumentary', 'voice.design.chip.ancientDrama'] as const
const TAGS = ['笑', '咳嗽', '清嗓子', '叹气', '耳语', '愤怒', '悲伤', '惊讶'] as const
const PODCAST_TEMPLATE = '主持人：欢迎来到今天的双人播客，我们聊聊 AI 配音创作。\n嘉宾：[笑]这个话题我期待很久了。\n\n主持人：先用最简单的例子说明，什么样的声音适合旁白。\n嘉宾：我认为关键是稳定、清晰，并且情绪不过度夸张。\n主持人：那角色对白呢？\n嘉宾：角色对白需要更鲜明的音色差异，听众才能立刻分辨。\n\n主持人：最后给新手一个建议吧。\n嘉宾：先克隆或设计一个参考音色，再逐句生成、逐句锁定。'

type VoiceMode = 'speak' | 'design' | 'clone' | 'drama' | 'library'

interface VoicePanelProps {
  api: ImageGenApi
  active?: boolean
  onAddTakeToCanvas?: (takeId: string) => void
  /** One-shot selection request from the shared history rail. */
  focusEntryId?: string
  onFocusHandled?: () => void
  onSelectedChange?: (entryId: string | null) => void
  onHistoryChanged?: () => void
  /** Changes when another surface mutated the speech history (delete/clear). */
  historySyncToken?: number
  /** Used by the shared audio picker when a reference comes from music history. */
  musicHistory?: readonly MusicHistoryEntry[]
  videoHistory?: VideoHistoryEntry[]
  onVideoProduced?: (video: { url: string; mime: string; duration?: number; canvasId?: string; title?: string }) => void
}

function takeId(entryId: string, candidate: number): string {
  return `${entryId}:${candidate}`
}

function numeric(value: string): number | undefined {
  if (value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function statusLabel(status: SpeechTaskSummary['status']): string {
  if (status === 'queued') return tt('voice.status.queued')
  if (status === 'running') return tt('voice.status.running')
  if (status === 'completed') return tt('voice.status.completed')
  if (status === 'cancelled') return tt('voice.status.cancelled')
  if (status === 'unknown') return tt('voice.status.unknown')
  return tt('voice.status.failed')
}

function sourceLabel(source: VoiceRecord['source']): string {
  if (source === 'builtin') return tt('voice.source.builtin')
  if (source === 'design') return tt('voice.source.design')
  if (source === 'clone') return tt('voice.source.clone')
  return tt('voice.source.take')
}

function insertAtCursor(area: HTMLTextAreaElement | null, value: string, setter: (next: string) => void, current: string): void {
  if (area === null) { setter(current + value); return }
  const start = area.selectionStart ?? current.length
  const end = area.selectionEnd ?? current.length
  setter(current.slice(0, start) + value + current.slice(end))
}

function fileVideoTarget(video: VideoHistoryEntry): MusicVideoTarget | undefined {
  const file = video.videos[0]
  if (file === undefined) return undefined
  return {
    url: file.url,
    ...file.mime === undefined ? {} : { mime: file.mime },
    ...file.duration === undefined ? {} : { durationSeconds: file.duration },
    title: video.prompt.slice(0, 60),
  }
}

export function VoicePanel({ api, active = true, onAddTakeToCanvas, focusEntryId, onFocusHandled, onSelectedChange, onHistoryChanged, historySyncToken, musicHistory = [], videoHistory = [], onVideoProduced }: VoicePanelProps) {
  const [mode, setMode] = useState<VoiceMode>('speak')
  const [voices, setVoices] = useState<VoiceRecord[]>([])
  const [tasks, setTasks] = useState<SpeechTaskSummary[]>([])
  const [history, setHistory] = useState<SpeechHistoryEntry[]>([])
  /** null means "follow the newest entry"; the shared rail sets a specific id. */
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // 配音
  const [speakText, setSpeakText] = useState('')
  const [speakVoiceId, setSpeakVoiceId] = useState('')
  const [speakPresetId, setSpeakPresetId] = useState('')
  const [instructions, setInstructions] = useState('')
  const [candidates, setCandidates] = useState(3)
  const [speed, setSpeed] = useState('')
  const [gainDb, setGainDb] = useState('')
  const [pitch, setPitch] = useState('')
  const [collapseGuard, setCollapseGuard] = useState(true)
  const speakRef = useRef<HTMLTextAreaElement | null>(null)

  // 声音设计
  const [designDescription, setDesignDescription] = useState('')
  const [trialLine, setTrialLine] = useState(tt('voice.design.trialDefault'))

  // 声音克隆
  const [cloneName, setCloneName] = useState('')
  const [cloneMedia, setCloneMedia] = useState<MediaSlotValue | null>(null)
  const cloneAudio = cloneMedia?.dataUrl ?? ''
  const [trimStart, setTrimStart] = useState('0')
  const [trimEnd, setTrimEnd] = useState('')
  const [refText, setRefText] = useState('')
  const savedCloneVoiceRef = useRef<VoiceRecord | undefined>(undefined)

  // 音色库
  const [libraryFilter, setLibraryFilter] = useState('')
  const [librarySource, setLibrarySource] = useState<'all' | VoiceRecord['source']>('all')
  const [editingVoice, setEditingVoice] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [editTags, setEditTags] = useState('')
  const [editRefText, setEditRefText] = useState('')
  const [presetDrafts, setPresetDrafts] = useState<Record<string, { name: string; direction: string }>>({})

  // 多角色对白
  const [projectId, setProjectId] = useState(() => `drama-${Date.now().toString(36)}`)
  const [projectName, setProjectName] = useState(tt('voice.drama.defaultName'))
  const [projects, setProjects] = useState<VoiceDramaProject[]>([])
  const [script, setScript] = useState('')
  const [lines, setLines] = useState<VoiceDramaLine[]>([])
  const [cast, setCast] = useState<Record<string, { voiceId: string; model: SpeechModel; presetId: string }>>({})
  const [lineBusy, setLineBusy] = useState<Record<string, boolean>>({})
  const [previewing, setPreviewing] = useState(false)
  const [previewUrl, setPreviewUrl] = useState('')
  const previewObjectUrl = useRef('')
  const [exporting, setExporting] = useState(false)

  // 配到视频 picker
  const [mixingTake, setMixingTake] = useState<string | null>(null)
  const [mixVideoIndex, setMixVideoIndex] = useState('')
  const [mixBusy, setMixBusy] = useState<'mix' | 'replace' | null>(null)
  // 给语音加配乐（音乐历史 → 新语音成品）
  const [bgmTake, setBgmTake] = useState<string | null>(null)
  const [bgmEntryId, setBgmEntryId] = useState('')
  const [bgmVolume, setBgmVolume] = useState('25')
  const [bgmBusy, setBgmBusy] = useState(false)

  const refreshVoices = useCallback(async (): Promise<void> => {
    try { setVoices(await api.voiceList()) } catch { /* library read is non-fatal */ }
  }, [api])
  const refreshHistory = useCallback(async (): Promise<void> => {
    try {
      setHistory(await api.voiceHistoryList())
      onHistoryChanged?.()
    } catch { /* task polling still carries live state */ }
  }, [api, onHistoryChanged])
  const refreshTasks = useCallback(async (): Promise<void> => {
    try { setTasks(await api.voiceTaskList()) } catch { /* transient poll failure */ }
  }, [api])
  const refreshProjects = useCallback(async (): Promise<void> => {
    try { setProjects(await api.voiceProjectsList()) } catch { /* saved projects are non-fatal */ }
  }, [api])

  useEffect(() => {
    if (!active) return
    void refreshVoices()
    void refreshHistory()
    void refreshTasks()
    void refreshProjects()
  }, [active, api, refreshVoices, refreshHistory, refreshTasks, refreshProjects])

  const selectedEntry = selectedEntryId === null
    ? history[0]
    : history.find(entry => entry.id === selectedEntryId) ?? history[0]

  useEffect(() => {
    if (focusEntryId === undefined) return
    setSelectedEntryId(focusEntryId)
    onFocusHandled?.()
  }, [focusEntryId, onFocusHandled])

  useEffect(() => {
    if (!active || historySyncToken === undefined) return
    void refreshHistory()
  }, [active, historySyncToken, refreshHistory])

  useEffect(() => {
    onSelectedChange?.(selectedEntry?.id ?? null)
  }, [onSelectedChange, selectedEntry?.id])

  const hasLive = tasks.some(task => task.status === 'queued' || task.status === 'running')
  useEffect(() => {
    if (!active || !hasLive) return
    const timer = window.setInterval(() => {
      void refreshTasks()
      void refreshHistory()
      void refreshProjects()
    }, POLL_INTERVAL_MS)
    return () => { window.clearInterval(timer) }
  }, [active, hasLive, refreshTasks, refreshHistory, refreshProjects])

  const speakVoice = voices.find(voice => voice.id === speakVoiceId)
  const speakPreset = speakVoice?.presets.find(preset => preset.id === speakPresetId)
  const effectiveInstruction = speakPreset?.direction ?? instructions
  const submitSpeech = useCallback(async (request: SpeechGenerateRequest): Promise<void> => {
    setError(null)
    setNotice(null)
    setBusy(true)
    try {
      await api.voiceTaskSubmit({ collapseGuard, ...request })
      // Follow the pending run in the result stage; the shared rail still
      // keeps every other entry one click away.
      setSelectedEntryId(null)
      setNotice(tt('voice.notice.submitted'))
      await refreshTasks()
      await refreshHistory()
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }, [api, refreshTasks, refreshHistory, collapseGuard])

  const post = useMemo(() => ({
    ...numeric(speed) === undefined ? {} : { speed: numeric(speed) },
    ...numeric(gainDb) === undefined ? {} : { gainDb: numeric(gainDb) },
    ...numeric(pitch) === undefined ? {} : { pitchSemitones: numeric(pitch) },
  }), [speed, gainDb, pitch])

  const submitSpeak = async (model: SpeechModel, quick = false): Promise<void> => {
    if (speakText.trim() === '') { setError(tt('voice.error.needText')); return }
    await submitSpeech({
      purpose: 'speak',
      model,
      text: speakText,
      ...speakVoiceId === '' ? {} : { voiceId: speakVoiceId },
      ...effectiveInstruction.trim() === '' ? {} : { instructions: effectiveInstruction },
      candidates: quick ? 1 : candidates,
      post,
    })
  }

  const submitDesign = async (): Promise<void> => {
    if (designDescription.trim() === '') { setError(tt('voice.error.needDesign')); return }
    if (trialLine.trim() === '') { setError(tt('voice.error.needTrial')); return }
    await submitSpeech({ purpose: 'design', model: 'tts2', text: trialLine, instructions: designDescription, candidates: 3 })
  }

  const onCloneMediaChange = (next: MediaSlotValue | null): void => {
    savedCloneVoiceRef.current = undefined
    setCloneMedia(next)
    if (next === null) return
    // A generated speech entry carries its exact source text. A song, recording
    // or local file does not — never leave the previous clip's transcript on it.
    setRefText(next.transcript ?? '')
    if (cloneName.trim() === '') setCloneName(next.name.replace(/\.[^.]+$/, ''))
  }

  const saveClone = async (): Promise<VoiceRecord | undefined> => {
    if (cloneAudio === '') { setError(tt('voice.error.needCloneAudio')); return undefined
    }
    if (refText.trim() === '') { setError(tt('voice.error.needTranscript')); return undefined }
    const saved = savedCloneVoiceRef.current
    if (saved !== undefined) {
      const current = await api.voiceList().catch(() => voices)
      if (current.some(voice => voice.id === saved.id)) return saved
      savedCloneVoiceRef.current = undefined
    }
    setBusy(true)
    setError(null)
    try {
      const voice = await api.voiceCreate({
        mode: 'upload',
        name: cloneName,
        refText,
        audioDataUrl: cloneAudio,
        trimStart: numeric(trimStart) ?? 0,
        ...numeric(trimEnd) === undefined ? {} : { trimEnd: numeric(trimEnd) },
        tags: ['clone'],
      })
      savedCloneVoiceRef.current = voice
      await refreshVoices()
      setNotice(tt('voice.notice.voiceSaved'))
      return voice
    } catch (caught) {
      setError(errorMessage(caught))
      return undefined
    } finally { setBusy(false) }
  }

  const testVoice = async (voiceId: string, model: SpeechModel): Promise<void> => {
    await submitSpeech({ purpose: 'clone-test', model, text: trialLine || tt('voice.design.trialDefault'), voiceId, candidates: 1 })
  }

  const saveTakeAsVoice = useCallback(async (entry: SpeechHistoryEntry, candidate: number, andPerform = false): Promise<void> => {
    const audio = entry.audios.find(row => row.candidate === candidate)
    if (audio === undefined) return
    const name = window.prompt(tt('voice.prompt.voiceName'), entry.title.slice(0, 24) || tt('voice.untitled'))
    if (name === null || name.trim() === '') return
    setError(null)
    try {
      const voice = await api.voiceCreate({
        mode: 'take',
        takeId: takeId(entry.id, candidate),
        name,
        refText: entry.text,
        source: entry.purpose === 'design' ? 'design' : 'take',
        ...entry.instructions === undefined ? {} : { designInstruction: entry.instructions },
      })
      await refreshVoices()
      setNotice(tt('voice.notice.voiceSaved'))
      if (andPerform) {
        await api.voiceTaskSubmit({ purpose: 'clone-test', model: 'tts3', text: entry.text, voiceId: voice.id, candidates: 1, collapseGuard })
        setNotice(tt('voice.notice.performSubmitted'))
        await refreshTasks()
      }
    } catch (caught) { setError(errorMessage(caught)) }
  }, [api, refreshVoices, refreshTasks, collapseGuard])

  const loadProject = (id: string): void => {
    const project = projects.find(row => row.id === id)
    if (project === undefined) return
    setProjectId(project.id)
    setProjectName(project.name)
    setScript(project.script)
    setLines(project.lines)
    const nextCast: Record<string, { voiceId: string; model: SpeechModel; presetId: string }> = {}
    for (const line of project.lines) {
      if (nextCast[line.role] === undefined) {
        nextCast[line.role] = { voiceId: line.voiceId ?? '', model: line.model ?? 'tts3', presetId: line.presetId ?? '' }
      }
    }
    setCast(nextCast)
    setNotice(tt('voice.notice.projectLoaded'))
  }

  const newProject = (): void => {
    setProjectId(`drama-${Date.now().toString(36)}`)
    setProjectName(tt('voice.drama.defaultName'))
    setScript('')
    setLines([])
    setCast({})
  }

  // Parsing auto-casts every role to a distinct library voice: tts3 without a
  // reference is a random voice per request, so 不选音色 must be a deliberate
  // choice, never the accidental default. Chinese roles prefer Chinese voices.
  const autoCast = useCallback((parsed: VoiceDramaLine[]): Record<string, { voiceId: string; model: SpeechModel; presetId: string }> => {
    const zh = voices.filter(voice => voice.tags.some(tag => tag.includes('中文')))
    const en = voices.filter(voice => voice.tags.some(tag => tag.toLowerCase().includes('english') || tag.includes('英文')))
    const roleHasChinese = (role: string): boolean => parsed.some(line => line.role === role && /[\u4e00-\u9fff]/.test(line.text))
    const next = { ...cast }
    const used = new Set(Object.values(next).map(row => row.voiceId).filter(voiceId => voiceId !== ''))
    for (const role of [...new Set(parsed.map(line => line.role))]) {
      if ((next[role]?.voiceId ?? '') !== '') continue
      const preferred = roleHasChinese(role) ? zh : en
      const pool = preferred.length > 0 ? preferred : voices
      if (pool.length === 0) continue
      const fresh = pool.find(voice => !used.has(voice.id)) ?? pool[0]
      next[role] = { voiceId: fresh.id, model: next[role]?.model ?? 'tts3', presetId: next[role]?.presetId ?? '' }
      used.add(fresh.id)
    }
    return next
  }, [voices, cast])

  const parseScript = useCallback((input = script): void => {
    const parsed = parseVoiceScript(input)
    const nextCast = autoCast(parsed)
    setCast(nextCast)
    setLines(parsed.map(line => ({ ...line, ...nextCast[line.role] !== undefined ? { voiceId: nextCast[line.role].voiceId, model: nextCast[line.role].model, presetId: nextCast[line.role].presetId } : {} })))
  }, [script, autoCast])

  const importScriptFile = async (file: File | undefined): Promise<void> => {
    if (file === undefined) return
    const text = await file.text()
    if (/^WEBVTT|\d{2}:\d{2}:\d{2}[,.]\d+/m.test(text) && text.includes('-->')) {
      const parsed = parseVoiceSrt(text)
      const timed = parsed.lines
      const nextCast = autoCast(timed)
      setCast(nextCast)
      setScript(timed.map(line => `${line.role}：${line.text}`).join('\n'))
      setLines(timed.map(line => ({ ...line, ...nextCast[line.role] !== undefined ? { voiceId: nextCast[line.role].voiceId, model: nextCast[line.role].model, presetId: nextCast[line.role].presetId } : {} })))
      if (parsed.warnings.length > 0) setNotice(parsed.warnings.join(' '))
    } else {
      setScript(text)
      const parsed = parseVoiceScript(text)
      const nextCast = autoCast(parsed)
      setCast(nextCast)
      setLines(parsed.map(line => ({ ...line, ...nextCast[line.role] !== undefined ? { voiceId: nextCast[line.role].voiceId, model: nextCast[line.role].model, presetId: nextCast[line.role].presetId } : {} })))
    }
  }

  const roles = useMemo(() => [...new Set(lines.map(line => line.role))], [lines])
  useEffect(() => {
    setCast(current => {
      const next = { ...current }
      for (const role of roles) {
        if (next[role] === undefined) next[role] = { voiceId: '', model: role === '旁白' ? 'tts3' : 'tts3', presetId: '' }
      }
      return next
    })
  }, [roles])

  const updateCasting = (role: string, patch: Partial<{ voiceId: string; model: SpeechModel; presetId: string }>): void => {
    setCast(current => ({ ...current, [role]: { ...current[role] ?? { voiceId: '', model: 'tts3' as SpeechModel, presetId: '' }, ...patch } }))
    setLines(current => current.map(line => line.role === role ? { ...line, ...patch } : line))
  }

  const generateLine = async (line: VoiceDramaLine): Promise<void> => {
    if (line.locked === true) return
    const roleCast = cast[line.role]
    const model = line.model ?? roleCast?.model ?? 'tts3'
    const voiceId = line.voiceId ?? roleCast?.voiceId ?? ''
    const voice = voices.find(row => row.id === voiceId)
    const preset = voice?.presets.find(row => row.id === (line.presetId ?? roleCast?.presetId))
    const direction = line.direction ?? preset?.direction
    setLineBusy(current => ({ ...current, [line.id]: true }))
    try {
      await api.voiceTaskSubmit({
        purpose: 'drama-line',
        model,
        collapseGuard,
        text: line.text,
        ...voiceId === '' ? {} : { voiceId },
        ...direction === undefined || direction === '' ? {} : { instructions: direction },
        candidates: 1,
        projectId,
        lineId: line.id,
        role: line.role,
        lineNumber: lines.findIndex(row => row.id === line.id) + 1 || 1,
      })
      await refreshTasks()
    } catch (caught) { setError(errorMessage(caught)) } finally {
      setLineBusy(current => ({ ...current, [line.id]: false }))
    }
  }

  const chooseTake = (line: VoiceDramaLine, id: string): void => {
    setLines(current => current.map(row => row.id === line.id ? { ...row, takeId: id, locked: true } : row))
    // Locking a different candidate on the line a role's auto voice was
    // captured from must move the anchor: otherwise every later line keeps
    // cloning the first candidate and the role ends up with two voices.
    const autoVoice = autoVoices[line.role]
    if ((cast[line.role]?.voiceId ?? '') === '' && autoVoice !== undefined && autoVoice.lineId === line.id) {
      void (async () => {
        try {
          const merged = await api.voiceProjectReanchor({ projectId, role: line.role, takeId: id })
          setProjects(current => [merged, ...current.filter(row => row.id !== merged.id)])
        } catch (caught) { setNotice(errorMessage(caught)) }
      })()
    }
  }

  const replacePreviewUrl = useCallback((url: string): void => {
    if (previewObjectUrl.current !== '') URL.revokeObjectURL(previewObjectUrl.current)
    previewObjectUrl.current = url
    setPreviewUrl(url)
  }, [])

  useEffect(() => {
    replacePreviewUrl('')
  }, [lines, replacePreviewUrl])

  useEffect(() => () => {
    if (previewObjectUrl.current !== '') URL.revokeObjectURL(previewObjectUrl.current)
  }, [])

  const currentProject = projects.find(project => project.id === projectId)
  const autoVoices = currentProject?.autoVoices ?? {}

  const saveAutoVoice = async (role: string): Promise<void> => {
    const name = window.prompt(tt('voice.prompt.voiceName'), `${role} · ${tt('voice.drama.autoVoiceName')}`)
    if (name === null || name.trim() === '') return
    setError(null)
    try {
      await api.voiceCreate({ mode: 'project-auto', projectId, role, name: name.trim() })
      await refreshVoices()
      setNotice(tt('voice.notice.voiceSaved'))
    } catch (caught) { setError(errorMessage(caught)) }
  }

  const saveProject = async (): Promise<void> => {
    try {
      const saved = await api.voiceProjectSave({ id: projectId, name: projectName, script, lines })
      setProjectId(saved.id)
      await refreshProjects()
      setNotice(tt('voice.notice.projectSaved'))
    } catch (caught) { setError(errorMessage(caught)) }
  }

  const previewDrama = async (): Promise<void> => {
    setPreviewing(true)
    setError(null)
    try {
      const blob = await api.voiceDramaPreview({ lines })
      replacePreviewUrl(URL.createObjectURL(blob))
    } catch (caught) { setError(errorMessage(caught)) } finally { setPreviewing(false) }
  }

  const exportDrama = async (): Promise<void> => {
    setExporting(true)
    setError(null)
    try {
      const blob = await api.voiceDramaExport({ name: projectName, lines, projectId })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `${projectName || 'voice-drama'}.zip`
      anchor.click()
      URL.revokeObjectURL(url)
      // The export route also persists the mixdown as a "drama final" record.
      await refreshHistory()
    } catch (caught) { setError(errorMessage(caught)) } finally { setExporting(false) }
  }

  const startVoiceEdit = (voice: VoiceRecord): void => {
    setEditingVoice(voice.id)
    setEditName(voice.name)
    setEditTags(voice.tags.join(', '))
    setEditRefText(voice.refText)
  }

  const saveVoiceEdit = async (voice: VoiceRecord): Promise<void> => {
    try {
      const updated = await api.voiceUpdate(voice.id, { name: editName, tags: editTags.split(/[，,]/).map(tag => tag.trim()).filter(Boolean), refText: editRefText })
      setVoices(await api.voiceList().catch(() => updated))
      setEditingVoice(null)
    } catch (caught) { setError(errorMessage(caught)) }
  }

  const addPreset = async (voice: VoiceRecord): Promise<void> => {
    const draft = presetDrafts[voice.id]
    if (draft === undefined || draft.name.trim() === '' || draft.direction.trim() === '') return
    try {
      const presets = [...voice.presets, { id: `preset-${Date.now().toString(36)}`, name: draft.name.trim(), direction: draft.direction.trim() }]
      const updated = await api.voiceUpdate(voice.id, { presets })
      setVoices(await api.voiceList().catch(() => updated))
      setPresetDrafts(current => ({ ...current, [voice.id]: { name: '', direction: '' } }))
    } catch (caught) { setError(errorMessage(caught)) }
  }

  const submitBgm = async (): Promise<void> => {
    if (bgmTake === null || bgmEntryId === '') return
    const volume = Number(bgmVolume)
    if (!Number.isFinite(volume)) { setError(tt('voice.bgm.badVolume')); return }
    setBgmBusy(true)
    setError(null)
    try {
      const result = await api.voiceMixMusic(bgmTake, bgmEntryId, Math.min(100, Math.max(0, volume)) / 100)
      await refreshHistory()
      if (result.entryId !== undefined) setSelectedEntryId(result.entryId)
      setBgmTake(null)
      setNotice(tt('voice.notice.bgmDone'))
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBgmBusy(false)
    }
  }

  const renderTake = (entry: SpeechHistoryEntry, audio: SpeechHistoryEntry['audios'][number]): React.JSX.Element => {
    const id = takeId(entry.id, audio.candidate)
    return <div key={id} className={css.historyCard}>
      <div className={css.historyTitleRow}>
        <div className={css.historyTitle}>{tt('voice.take.candidate', { count: audio.candidate })}</div>
        <div className={css.historyTime}>{audio.duration === undefined ? '' : `${audio.duration.toFixed(1)}s`}</div>
      </div>
      <audio controls preload="metadata" src={audio.url} className={css.voicePlayer} />
      {audio.suspectedCollapse === true ? <div className={css.warning}>{tt('voice.take.suspectedCollapse')}</div> : null}
      <div className={css.historyMeta}>{entry.model} · seed {audio.seed ?? entry.seed ?? '—'} · {tt('voice.take.chunks', { count: audio.chunks })}{audio.attempts !== undefined && audio.attempts > audio.chunks ? ` · ${tt('voice.take.retried', { count: audio.attempts })}` : ''}</div>
      <div className={css.cardActions}>
        <a className={css.smallButton} href={audio.url} download>{tt('voice.action.download')}</a>
        {entry.purpose !== 'drama-final' && entry.purpose !== 'speech-bgm' ? <button type="button" className={css.smallButton} onClick={() => { void saveTakeAsVoice(entry, audio.candidate) }}>{tt('voice.action.saveVoice')}</button> : null}
        {entry.purpose === 'design' ? <button type="button" className={css.smallButton} onClick={() => { void saveTakeAsVoice(entry, audio.candidate, true) }}>{tt('voice.action.performTts3')}</button> : null}
        {onAddTakeToCanvas !== undefined ? <button type="button" className={css.smallButton} onClick={() => onAddTakeToCanvas(id)}>{tt('voice.action.toCanvas')}</button> : null}
        {entry.purpose !== 'speech-bgm' ? <button type="button" className={css.smallButton} disabled={musicHistory.length === 0} title={musicHistory.length === 0 ? tt('voice.bgm.noMusic') : undefined} onClick={() => { setBgmTake(id); setBgmEntryId(''); setBgmVolume('25'); setMixingTake(null); setError(null) }}>{tt('voice.action.addMusic')}</button> : null}
        <button type="button" className={css.smallButton} onClick={() => { setMixingTake(id); setMixVideoIndex(''); setBgmTake(null) }}>{tt('voice.action.toVideo')}</button>
      </div>
    </div>
  }

  const modeItems: Array<{ key: VoiceMode; name: string; hint: string }> = [
    { key: 'speak', name: tt('voice.mode.speak'), hint: tt('voice.mode.speakHint') },
    { key: 'design', name: tt('voice.mode.design'), hint: tt('voice.mode.designHint') },
    { key: 'clone', name: tt('voice.mode.clone'), hint: tt('voice.mode.cloneHint') },
    { key: 'drama', name: tt('voice.mode.drama'), hint: tt('voice.mode.dramaHint') },
    { key: 'library', name: tt('voice.mode.library'), hint: tt('voice.mode.libraryHint') },
  ]

  return <div className={css.workspace} data-music-workspace="" data-voice-workspace="">
    <aside className={css.modeRail}>
      <h2 className={css.railTitle}>{tt('voice.nav')}</h2>
      {modeItems.map(item => <button key={item.key} type="button" className={css.modeButton} data-active={mode === item.key} onClick={() => setMode(item.key)}>
        <span className={css.modeName}>{item.name}</span>
        <span className={css.modeHint}>{item.hint}</span>
      </button>)}
    </aside>

    <section className={css.composer}>
      <div className={css.composerScroll}>
        {mode === 'speak' ? <>
          <div className={css.titleBlock}>
            <h2 className={css.title}>{tt('voice.speak.title')}</h2>
            <p className={css.subtitle}>{tt('voice.speak.subtitle')}</p>
          </div>
          <div className={css.field}>
            <label className={css.label}>{tt('voice.field.text')}</label>
            <textarea ref={speakRef} className={`${css.textarea} ${css.lyricsBox}`} value={speakText} onChange={event => setSpeakText(event.target.value)} placeholder={tt('voice.speak.placeholder')} />
          </div>
          <div className={css.field}>
            <label className={css.label}>{tt('voice.field.tags')}</label>
            <div className={css.segmentRow}>{TAGS.map(tag => <button key={tag} type="button" className={css.segmentChip} onClick={() => insertAtCursor(speakRef.current, `[${tag}]`, setSpeakText, speakText)}>[{tag}]</button>)}</div>
            <div className={css.hint}>{tt('voice.tags.hint')}</div>
          </div>
          <div className={css.field}>
            <label className={css.label}>{tt('voice.field.voice')}</label>
            <select className={css.input} value={speakVoiceId} onChange={event => { setSpeakVoiceId(event.target.value); setSpeakPresetId('') }}>
              <option value="">{tt('voice.voice.none')}</option>
              {voices.map(voice => <option key={voice.id} value={voice.id}>{voice.name} · {sourceLabel(voice.source)}</option>)}
            </select>
            {speakVoiceId === '' ? <div className={css.warning}>{tt('voice.warning.randomTts3')}</div> : null}
          </div>
          {speakVoice !== undefined && speakVoice.presets.length > 0 ? <div className={css.field}>
            <label className={css.label}>{tt('voice.field.preset')}</label>
            <select className={css.input} value={speakPresetId} onChange={event => setSpeakPresetId(event.target.value)}>
              <option value="">{tt('voice.preset.none')}</option>
              {speakVoice.presets.map(preset => <option key={preset.id} value={preset.id}>{preset.name}</option>)}
            </select>
          </div> : null}
          <div className={css.field}>
            <label className={css.label}>{tt('voice.field.direction')}</label>
            <textarea className={css.textarea} value={effectiveInstruction} onChange={event => { setInstructions(event.target.value); setSpeakPresetId('') }} placeholder={tt('voice.direction.placeholder')} />
            <div className={css.hint}>{tt('voice.direction.hint')}</div>
          </div>
          <div className={css.field}>
            <label className={css.label}>{tt('voice.field.candidates')}</label>
            <div className={css.segmentRow}>{[1, 2, 3, 4].map(count => <button key={count} type="button" className={css.segmentChip} data-active={candidates === count} onClick={() => setCandidates(count)}>{count}</button>)}</div>
          </div>
          <details className={css.advanced}>
            <summary>{tt('voice.post.title')}</summary>
            <div className={css.advancedGrid}>
              <div className={css.field}><label className={css.label}>{tt('voice.post.speed')}</label><input className={css.input} value={speed} onChange={event => setSpeed(event.target.value)} placeholder="0.5–2" /></div>
              <div className={css.field}><label className={css.label}>{tt('voice.post.gain')}</label><input className={css.input} value={gainDb} onChange={event => setGainDb(event.target.value)} placeholder="dB" /></div>
              <div className={css.field}><label className={css.label}>{tt('voice.post.pitch')}</label><input className={css.input} value={pitch} onChange={event => setPitch(event.target.value)} placeholder={tt('voice.post.pitchPlaceholder')} /></div>
            </div>
            <div className={css.hint}>{tt('voice.post.hint')}</div>
          </details>
          <label className={css.checkRow}>
            <input type="checkbox" checked={collapseGuard} onChange={event => setCollapseGuard(event.target.checked)} />
            <span>{tt('voice.collapseGuard')}</span>
          </label>
          <div className={css.cardActions}>
            <button type="button" className={css.smallButton} disabled={busy} onClick={() => { void submitSpeak('tts2', true) }}>{tt('voice.action.quick')}</button>
            <button type="button" className={css.primaryButton} disabled={busy} onClick={() => { void submitSpeak('tts3') }}>{busy ? tt('voice.submitting') : tt('voice.action.final')}</button>
          </div>
        </> : null}

        {mode === 'design' ? <>
          <div className={css.titleBlock}>
            <h2 className={css.title}>{tt('voice.design.title')}</h2>
            <p className={css.subtitle}>{tt('voice.design.subtitle')}</p>
          </div>
          <div className={css.field}>
            <label className={css.label}>{tt('voice.field.description')}</label>
            <textarea className={`${css.textarea} ${css.promptBox}`} value={designDescription} onChange={event => setDesignDescription(event.target.value)} placeholder={tt('voice.design.placeholder')} />
            <div className={css.segmentRow}>{QUICK_CHIPS.map(key => <button key={key} type="button" className={css.segmentChip} onClick={() => setDesignDescription(current => current === '' ? tt(key) : `${current}，${tt(key)}`)}>{tt(key)}</button>)}</div>
          </div>
          <div className={css.field}>
            <label className={css.label}>{tt('voice.field.trial')}</label>
            <textarea className={css.textarea} value={trialLine} onChange={event => setTrialLine(event.target.value)} />
          </div>
          <div className={css.hint}>{tt('voice.design.hint')}</div>
          <button type="button" className={css.primaryButton} disabled={busy} onClick={() => { void submitDesign() }}>{busy ? tt('voice.submitting') : tt('voice.action.design')}</button>
          <div className={css.hint}>{tt('voice.design.comboHint')}</div>
        </> : null}

        {mode === 'clone' ? <>
          <div className={css.titleBlock}>
            <h2 className={css.title}>{tt('voice.clone.title')}</h2>
            <p className={css.subtitle}>{tt('voice.clone.subtitle')}</p>
          </div>
          <div className={css.warning}>{tt('voice.clone.rules')}</div>
          <div className={css.field}>
            <label className={css.label}>{tt('voice.field.audio')}</label>
            <MediaSlot
              value={cloneMedia}
              onChange={onCloneMediaChange}
              voiceHistory={history.filter(entry => entry.purpose !== 'speech-bgm')}
              musicHistory={musicHistory}
              accept="audio/wav,audio/mpeg,audio/mp4,audio/flac,.wav,.mp3,.m4a,.flac"
              maxBytes={20 * 1024 * 1024}
              minRecordSeconds={3}
              maxRecordSeconds={15}
              placeholder={tt('voice.clone.dropzone')}
            />
          </div>
          <div className={css.advancedGrid}>
            <div className={css.field}><label className={css.label}>{tt('voice.field.trimStart')}</label><input className={css.input} value={trimStart} onChange={event => { savedCloneVoiceRef.current = undefined; setTrimStart(event.target.value) }} /></div>
            <div className={css.field}><label className={css.label}>{tt('voice.field.trimEnd')}</label><input className={css.input} value={trimEnd} onChange={event => { savedCloneVoiceRef.current = undefined; setTrimEnd(event.target.value) }} placeholder={tt('voice.clone.trimEndPlaceholder')} /></div>
          </div>
          <div className={css.field}><label className={css.label}>{tt('voice.field.name')}</label><input className={css.input} value={cloneName} onChange={event => { savedCloneVoiceRef.current = undefined; setCloneName(event.target.value) }} /></div>
          <div className={css.field}>
            <label className={css.label}>{tt('voice.field.transcript')}</label>
            <textarea className={css.textarea} value={refText} onChange={event => { savedCloneVoiceRef.current = undefined; setRefText(event.target.value) }} placeholder={tt('voice.clone.transcriptPlaceholder')} />
            <div className={css.hint}>{tt('voice.clone.transcriptHint')}</div>
          </div>
          <div className={css.field}>
            <label className={css.label}>{tt('voice.field.trial')}</label>
            <textarea className={css.textarea} value={trialLine} onChange={event => setTrialLine(event.target.value)} />
          </div>
          <div className={css.cardActions}>
            <button type="button" className={css.primaryButton} disabled={busy} onClick={() => { void saveClone() }}>{tt('voice.action.saveClone')}</button>
            <button type="button" className={css.smallButton} disabled={busy} onClick={() => { void (async () => { const voice = await saveClone(); if (voice !== undefined) await testVoice(voice.id, 'tts2') })() }}>{tt('voice.action.testTts2')}</button>
            <button type="button" className={css.smallButton} disabled={busy} onClick={() => { void (async () => { const voice = await saveClone(); if (voice !== undefined) await testVoice(voice.id, 'tts3') })() }}>{tt('voice.action.testTts3')}</button>
          </div>
        </> : null}

        {mode === 'drama' ? <>
          <div className={css.titleBlock}>
            <h2 className={css.title}>{tt('voice.drama.title')}</h2>
            <p className={css.subtitle}>{tt('voice.drama.subtitle')}</p>
          </div>
          <div className={css.field}>
            <label className={css.label}>{tt('voice.field.projectName')}</label>
            <input className={css.input} value={projectName} onChange={event => setProjectName(event.target.value)} />
          </div>
          <div className={css.field}>
            <label className={css.label}>{tt('voice.field.savedProjects')}</label>
            <div className={css.cardActions}>
              <select className={css.input} value={projects.some(project => project.id === projectId) ? projectId : ''} onChange={event => { if (event.target.value !== '') loadProject(event.target.value) }}>
                <option value="">{tt('voice.project.choose')}</option>
                {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
              </select>
              <button type="button" className={css.smallButton} onClick={newProject}>{tt('voice.project.new')}</button>
            </div>
          </div>
          <div className={css.field}>
            <div className={css.labelRow}><label className={css.label}>{tt('voice.field.script')}</label><div className={css.cardActions}><input type="file" accept=".txt,.md,.srt" onChange={event => { void importScriptFile(event.target.files?.[0]) }} /><button type="button" className={css.linkButton} onClick={() => { setScript(PODCAST_TEMPLATE); const parsed = parseVoiceScript(PODCAST_TEMPLATE); const nextCast = autoCast(parsed); setCast(nextCast); setLines(parsed.map(line => ({ ...line, ...nextCast[line.role] !== undefined ? { voiceId: nextCast[line.role].voiceId, model: nextCast[line.role].model, presetId: nextCast[line.role].presetId } : {} }))) }}>{tt('voice.action.podcastTemplate')}</button></div></div>
            <textarea className={`${css.textarea} ${css.scoreBox}`} value={script} onChange={event => setScript(event.target.value)} placeholder={tt('voice.drama.scriptPlaceholder')} />
            <div className={css.cardActions}><button type="button" className={css.smallButton} onClick={() => parseScript()}>{tt('voice.action.parseScript')}</button><button type="button" className={css.smallButton} onClick={() => { void saveProject() }}>{tt('voice.action.saveProject')}</button></div>
          </div>
          {roles.length > 0 ? <div className={css.field}>
            <label className={css.label}>{tt('voice.drama.casting')}</label>
            {roles.map(role => <div key={role} className={css.referenceSummary} data-ready="true">
              <strong>{role}</strong>
              <div className={css.advancedGrid}>
                <select className={css.input} value={cast[role]?.voiceId ?? ''} onChange={event => updateCasting(role, { voiceId: event.target.value, presetId: '' })}>
                  <option value="">{tt('voice.voice.none')}</option>
                  {voices.map(voice => <option key={voice.id} value={voice.id}>{voice.name}</option>)}
                </select>
                <select className={css.input} value={cast[role]?.model ?? 'tts3'} onChange={event => updateCasting(role, { model: event.target.value === 'tts2' ? 'tts2' : 'tts3' })}>
                  <option value="tts3">tts3 · Drama 3</option>
                  <option value="tts2">tts2 · Breeze</option>
                </select>
              </div>
              {(voices.find(voice => voice.id === cast[role]?.voiceId)?.presets.length ?? 0) > 0 ? <select className={css.input} value={cast[role]?.presetId ?? ''} onChange={event => updateCasting(role, { presetId: event.target.value })}>
                <option value="">{tt('voice.preset.none')}</option>
                {voices.find(voice => voice.id === cast[role]?.voiceId)?.presets.map(preset => <option key={preset.id} value={preset.id}>{preset.name}</option>)}
              </select> : null}
              {(cast[role]?.voiceId ?? '') === '' && autoVoices[role] !== undefined ? <div className={css.cardActions}>
                <span className={css.hint}>{tt('voice.drama.autoLocked', { line: autoVoices[role].lineNumber })}</span>
                <button type="button" className={css.linkButton} onClick={() => { void saveAutoVoice(role) }}>{tt('voice.action.saveVoice')}</button>
              </div> : null}
              {(cast[role]?.voiceId ?? '') === '' && autoVoices[role] === undefined ? <div className={css.hint}>{tt('voice.drama.noVoiceHint')}</div> : null}
            </div>)}
          </div> : null}
          <div className={css.hint}>{tt('voice.drama.lockedHint')}</div>
          <div className={css.field}>
            <label className={css.label}>{tt('voice.drama.lines')}</label>
            {lines.length === 0 ? <div className={css.hint}>{tt('voice.drama.empty')}</div> : lines.map(line => {
              const entries = history.filter(entry => entry.lineId === line.id)
              const roleAuto = autoVoices[line.role]
              const staleVoice = roleAuto?.reanchoredAt !== undefined && line.id !== roleAuto.lineId && entries.length > 0
                && Math.max(...entries.map(entry => entry.createdAt)) < roleAuto.reanchoredAt
              return <div key={line.id} className={css.referenceSummary} data-ready={line.locked === true}>
                <div className={css.historyTitleRow}><strong>{line.role}</strong><span>{line.locked === true ? tt('voice.drama.locked') : ''}</span></div>
                <div>{line.direction !== undefined ? `[${line.direction}] ` : ''}{line.text}</div>
                {staleVoice ? <div className={css.warning}>{tt('voice.drama.voiceChanged')}</div> : null}
                <div className={css.cardActions}>
                  <button type="button" className={css.smallButton} disabled={lineBusy[line.id] === true || line.locked === true} onClick={() => { void generateLine(line) }}>{line.locked === true ? tt('voice.drama.locked') : entries.length > 0 ? tt('voice.action.regenerate') : tt('voice.action.generateLine')}</button>
                  {line.locked === true ? <button type="button" className={css.linkButton} onClick={() => setLines(current => current.map(row => row.id === line.id ? { ...row, locked: false, takeId: undefined } : row))}>{tt('voice.action.unlock')}</button> : null}
                </div>
                {entries.slice(0, 2).map(entry => entry.audios.map(audio => {
                  const id = takeId(entry.id, audio.candidate)
                  return <div key={id} className={css.cardActions}>
                    <audio controls preload="metadata" src={audio.url} className={css.voicePlayer} />
                    <button type="button" className={css.smallButton} data-active={line.takeId === id} onClick={() => chooseTake(line, id)}>{line.takeId === id ? tt('voice.drama.chosen') : tt('voice.action.choose')}</button>
                  </div>
                }))}
              </div>
            })}
          </div>
          <div className={css.cardActions}>
            <button type="button" className={css.smallButton} disabled={previewing || !lines.some(line => line.takeId !== undefined)} onClick={() => { void previewDrama() }}>{previewing ? tt('voice.previewing') : tt('voice.action.previewDrama')}</button>
            <button type="button" className={css.primaryButton} disabled={exporting || !lines.some(line => line.takeId !== undefined)} onClick={() => { void exportDrama() }}>{exporting ? tt('voice.exporting') : tt('voice.action.exportDrama')}</button>
          </div>
          {previewUrl !== '' ? <audio controls preload="auto" src={previewUrl} className={css.voicePlayer} /> : null}
        </> : null}

        {mode === 'library' ? <>
          <div className={css.titleBlock}>
            <h2 className={css.title}>{tt('voice.library.title')}</h2>
            <p className={css.subtitle}>{tt('voice.library.subtitle')}</p>
          </div>
          <div className={css.advancedGrid}>
            <input className={css.input} value={libraryFilter} onChange={event => setLibraryFilter(event.target.value)} placeholder={tt('voice.library.filter')} />
            <select className={css.input} value={librarySource} onChange={event => setLibrarySource(event.target.value as 'all' | VoiceRecord['source'])}>
              <option value="all">{tt('voice.source.all')}</option>
              <option value="builtin">{tt('voice.source.builtin')}</option>
              <option value="design">{tt('voice.source.design')}</option>
              <option value="clone">{tt('voice.source.clone')}</option>
              <option value="take">{tt('voice.source.take')}</option>
            </select>
          </div>
          {voices.filter(voice => (librarySource === 'all' || voice.source === librarySource) && (libraryFilter.trim() === '' || `${voice.name} ${voice.tags.join(' ')}`.toLowerCase().includes(libraryFilter.trim().toLowerCase()))).map(voice => <div key={voice.id} className={css.referenceSummary} data-ready="true">
            {editingVoice === voice.id ? <>
              <input className={css.input} value={editName} onChange={event => setEditName(event.target.value)} />
              <input className={css.input} value={editTags} onChange={event => setEditTags(event.target.value)} placeholder={tt('voice.library.tagsPlaceholder')} />
              <textarea className={css.textarea} value={editRefText} onChange={event => setEditRefText(event.target.value)} />
              <div className={css.cardActions}><button type="button" className={css.smallButton} onClick={() => { void saveVoiceEdit(voice) }}>{tt('voice.action.save')}</button><button type="button" className={css.linkButton} onClick={() => setEditingVoice(null)}>{tt('voice.action.cancelEdit')}</button></div>
            </> : <>
              <div className={css.historyTitleRow}><strong>{voice.name}</strong><span>{sourceLabel(voice.source)} · {voice.duration.toFixed(1)}s</span></div>
              <audio controls preload="metadata" src={voice.url} className={css.voicePlayer} />
              <div className={css.historyMeta}>{voice.tags.join(' · ') || tt('voice.library.noTags')} · {voice.sampleRate / 1000}kHz</div>
              <div className={css.hint}>{tt('voice.library.refText')}：{voice.refText}</div>
              {voice.origin !== undefined ? <div className={css.hint}>{tt('voice.library.origin')}：{voice.origin.repo} · {voice.origin.license}{voice.origin.commit === undefined ? '' : ` · ${voice.origin.commit.slice(0, 10)}`}</div> : null}
              {voice.designInstruction !== undefined ? <div className={css.hint}>{tt('voice.library.designInstruction')}：{voice.designInstruction}</div> : null}
              <div className={css.cardActions}>
                {voice.source !== 'builtin' ? <button type="button" className={css.smallButton} onClick={() => startVoiceEdit(voice)}>{tt('voice.action.edit')}</button> : null}
                {voice.source !== 'builtin' ? <button type="button" className={css.smallButton} onClick={() => { if (window.confirm(tt('voice.confirm.deleteVoice'))) void api.voiceRemove(voice.id).then(setVoices).catch(caught => setError(errorMessage(caught))) }}>{tt('voice.action.delete')}</button> : null}
                <button type="button" className={css.smallButton} onClick={() => { void testVoice(voice.id, 'tts2') }}>{tt('voice.action.testTts2')}</button>
                <button type="button" className={css.smallButton} onClick={() => { void testVoice(voice.id, 'tts3') }}>{tt('voice.action.testTts3')}</button>
              </div>
              <div className={css.field}>
                <label className={css.label}>{tt('voice.library.presets')}</label>
                {voice.presets.map(preset => <div key={preset.id} className={css.historyMeta}><strong>{preset.name}</strong> · {preset.direction}</div>)}
                {voice.source !== 'builtin' ? <div className={css.advancedGrid}>
                  <input className={css.input} value={presetDrafts[voice.id]?.name ?? ''} onChange={event => setPresetDrafts(current => ({ ...current, [voice.id]: { name: event.target.value, direction: current[voice.id]?.direction ?? '' } }))} placeholder={tt('voice.preset.name')} />
                  <input className={css.input} value={presetDrafts[voice.id]?.direction ?? ''} onChange={event => setPresetDrafts(current => ({ ...current, [voice.id]: { name: current[voice.id]?.name ?? '', direction: event.target.value } }))} placeholder={tt('voice.preset.direction')} />
                  <button type="button" className={css.smallButton} onClick={() => { void addPreset(voice) }}>{tt('voice.action.addPreset')}</button>
                </div> : null}
              </div>
            </>}
          </div>)}
        </> : null}

        {error !== null ? <div className={css.error}>{error}</div> : null}
        {notice !== null ? <div className={css.notice}>{notice}</div> : null}
      </div>
    </section>

    <section className={css.voiceStage}>
      <div className={css.voiceStageHeader}>
        <div><h2 className={css.voiceStageTitle}>{tt('voice.results')}</h2><div className={css.hint}>{tt('voice.stage.hint')}</div></div>
      </div>
      <div className={css.stageScroll}>
        {tasks.length > 0 ? <div className={css.taskList}>{tasks.slice(0, 5).map(task => <div key={task.id} className={css.taskRow} data-status={task.status}>
          <div><strong>{statusLabel(task.status)}</strong> · {task.request.model} · {task.request.text.slice(0, 34)}</div>
          {task.error !== undefined ? <div className={css.hint}>{task.error}</div> : null}
          {task.status === 'queued' || task.status === 'running' ? <button type="button" className={css.linkButton} onClick={() => { void api.voiceTaskCancel(task.id).then(refreshTasks).catch(caught => setError(errorMessage(caught))) }}>{tt('voice.action.cancelTask')}</button> : null}
        </div>)}</div> : null}
        {selectedEntry === undefined ? <div className={css.emptyState}><div className={css.emptyTitle}>{tt('voice.empty.title')}</div><div className={css.hint}>{tt('voice.empty.hint')}</div></div> : <article key={selectedEntry.id} className={css.resultCard}>
          <div className={css.historyTitleRow}><h3 className={css.resultTitle}>{selectedEntry.title}</h3><span className={css.historyTime}>{new Date(selectedEntry.createdAt).toLocaleTimeString()}</span></div>
          <div className={css.historyMeta}>{selectedEntry.purpose === 'drama-final' ? tt('voice.kind.dramaFinal') : selectedEntry.model} · {selectedEntry.roles !== undefined && selectedEntry.roles.length > 0 ? selectedEntry.roles.join(' / ') : selectedEntry.voiceId !== undefined ? tt('voice.take.cloned') : tt('voice.take.noReference')}</div>
          {selectedEntry.warnings?.map(warning => <div key={warning} className={css.warning}>{warning}</div>)}
          {selectedEntry.audios.map(audio => renderTake(selectedEntry, audio))}
        </article>}
      </div>
      {mixingTake !== null ? <div className={css.mixBar}>
        <div className={css.label}>{tt('voice.mix.title')}</div>
        <select className={css.input} value={mixVideoIndex} onChange={event => setMixVideoIndex(event.target.value)}>
          <option value="">{tt('voice.mix.choose')}</option>
          {videoHistory.map((video, index) => <option key={video.id} value={String(index)}>{video.prompt.slice(0, 42)} · {new Date(video.createdAt).toLocaleDateString()}</option>)}
        </select>
        <div className={css.cardActions}>
          {(['mix', 'replace'] as const).map(kind => <button key={kind} type="button" className={css.smallButton} disabled={mixVideoIndex === '' || mixBusy !== null} onClick={() => {
            const video = videoHistory[Number(mixVideoIndex)]
            const target = video === undefined ? undefined : fileVideoTarget(video)
            if (target === undefined || mixingTake === null) return
            setMixBusy(kind)
            void api.voiceMixVideo(mixingTake, kind, target).then(result => {
              onVideoProduced?.({ ...result.video, ...target.canvasId === undefined ? {} : { canvasId: target.canvasId }, title: tt('voice.mix.produced') })
              setNotice(tt('voice.notice.mixed'))
              setMixingTake(null)
            }).catch(caught => setError(errorMessage(caught))).finally(() => setMixBusy(null))
          }}>{kind === 'mix' ? tt('voice.mix.mix') : tt('voice.mix.replace')}</button>)}
          <button type="button" className={css.linkButton} onClick={() => setMixingTake(null)}>{tt('voice.action.cancelEdit')}</button>
        </div>
      </div> : null}
      {bgmTake !== null ? <div className={css.mixBar} data-voice-bgm="">
        <div className={css.label}>{tt('voice.bgm.title')}</div>
        {musicHistory.length === 0
          ? <div className={css.hint}>{tt('voice.bgm.noMusic')}</div>
          : <select className={css.input} value={bgmEntryId} onChange={event => setBgmEntryId(event.target.value)}>
              <option value="">{tt('voice.bgm.choose')}</option>
              {musicHistory.map(entry => <option key={entry.id} value={entry.id}>{entry.title}{entry.audios[0]?.duration === undefined ? '' : ` · ${Math.round(entry.audios[0].duration)}s`}</option>)}
            </select>}
        <label className={css.hint}>{tt('voice.bgm.volume', { value: bgmVolume })}
          <input type="range" min="0" max="100" step="5" value={bgmVolume} onChange={event => setBgmVolume(event.target.value)} aria-label={tt('voice.bgm.volumeLabel')} />
        </label>
        <div className={css.cardActions}>
          <button type="button" className={css.primaryButton} disabled={bgmEntryId === '' || bgmBusy} onClick={() => { void submitBgm() }}>{bgmBusy ? tt('voice.bgm.submitting') : tt('voice.bgm.submit')}</button>
          <button type="button" className={css.linkButton} onClick={() => setBgmTake(null)}>{tt('voice.action.cancelEdit')}</button>
        </div>
      </div> : null}
    </section>
  </div>
}
