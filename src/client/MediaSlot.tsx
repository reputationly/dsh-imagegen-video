/**
 * One reusable audio input: drag a file or a history row in, select a take from
 * the shared history, or record through the microphone. It replaces the native
 * file inputs in the voice and music workbenches and never opens the system
 * picker by itself.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { errorMessage, tt } from './helpers.ts'
import type { MusicHistoryEntry, SpeechHistoryEntry } from '../protocol.ts'
import { canRecordAudio, encodePcmWav } from './audio-recording.ts'
import { onTablistKeyDown, tabIndexFor } from './tablist.ts'
import css from './media-slot.module.css'

export type MediaSourceKind = 'local' | 'history' | 'recording' | 'voice' | 'music'

export interface MediaSlotValue {
  dataUrl: string
  name: string
  bytes: number
  duration?: number
  /** Exact transcript when the source is a speech history entry. */
  transcript?: string
  sourceEntryId?: string
  sourceKind?: MediaSourceKind
}

interface MediaSlotProps {
  value: MediaSlotValue | null
  onChange: (value: MediaSlotValue | null) => void
  voiceHistory?: readonly SpeechHistoryEntry[]
  musicHistory?: readonly MusicHistoryEntry[]
  allowHistoryKinds?: readonly ('voice' | 'music')[]
  allowHistory?: boolean
  allowRecord?: boolean
  accept?: string
  maxBytes?: number
  minRecordSeconds?: number
  maxRecordSeconds?: number
  placeholder?: string
  disabled?: boolean
}

interface PickerItem {
  key: string
  kind: 'voice' | 'music'
  entryId: string
  title: string
  detail: string
  url: string
  duration?: number
  transcript?: string
  searchText: string
}

const PICKER_KINDS = ['all', 'voice', 'music'] as const

interface RecorderHandle {
  stream: MediaStream
  context: AudioContext
  source: MediaStreamAudioSourceNode
  processor: ScriptProcessorNode
  sink: GainNode
  chunks: Float32Array[]
  sampleRate: number
  timer: number
  startedAt: number
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => { resolve(String(reader.result ?? '')) }
    reader.onerror = () => { reject(reader.error ?? new Error('read failed')) }
    reader.readAsDataURL(blob)
  })
}

function audioContextCtor(): typeof AudioContext | undefined {
  if (typeof window === 'undefined') return undefined
  return window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
}

function durationLabel(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return ''
  const whole = Math.round(seconds)
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

function extensionForMime(mime: string | undefined): string {
  if (mime === undefined) return 'mp3'
  if (mime.includes('wav')) return 'wav'
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3'
  if (mime.includes('flac')) return 'flac'
  if (mime.includes('mp4') || mime.includes('m4a')) return 'm4a'
  return 'mp3'
}

function originKey(kind: MediaSourceKind | undefined): 'media.origin.history' | 'media.origin.recording' | 'media.origin.local' {
  if (kind === 'recording') return 'media.origin.recording'
  if (kind === 'voice' || kind === 'music' || kind === 'history') return 'media.origin.history'
  return 'media.origin.local'
}

function historyPayload(value: string): { kind: 'voice' | 'music'; id: string; candidate?: number } | undefined {
  try {
    const parsed = JSON.parse(value) as { kind?: unknown; id?: unknown; candidate?: unknown }
    if ((parsed.kind === 'voice' || parsed.kind === 'music') && typeof parsed.id === 'string') {
      return { kind: parsed.kind, id: parsed.id, ...typeof parsed.candidate === 'number' ? { candidate: parsed.candidate } : {} }
    }
  } catch {
    // not our payload
  }
  return undefined
}

export function MediaSlot({
  value,
  onChange,
  voiceHistory = [],
  musicHistory = [],
  allowHistoryKinds = ['voice', 'music'],
  allowHistory = true,
  allowRecord = true,
  accept = 'audio/wav,audio/mpeg,audio/mp4,audio/flac,.wav,.mp3,.m4a,.flac',
  maxBytes = 20 * 1024 * 1024,
  minRecordSeconds = 1,
  maxRecordSeconds = 60,
  placeholder,
  disabled = false,
}: MediaSlotProps): React.JSX.Element {
  const [dragOver, setDragOver] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerKind, setPickerKind] = useState<'all' | 'voice' | 'music'>('all')
  const [pickerQuery, setPickerQuery] = useState('')
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [loadingKey, setLoadingKey] = useState<string | null>(null)
  const [recording, setRecording] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const recorderRef = useRef<RecorderHandle | null>(null)
  const mountedRef = useRef(true)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)

  const historyItems = useMemo<PickerItem[]>(() => {
    const items: PickerItem[] = []
    if (allowHistoryKinds.includes('voice')) {
      for (const entry of voiceHistory) {
        for (const audio of entry.audios) {
          const duration = durationLabel(audio.duration)
          items.push({
            key: `voice:${entry.id}:${audio.candidate}`,
            kind: 'voice',
            entryId: entry.id,
            title: entry.title || entry.text.slice(0, 32),
            detail: [
              tt('voice.take.candidate', { count: audio.candidate }),
              duration,
            ].filter(part => part !== '').join(' · '),
            url: audio.url,
            ...audio.duration === undefined ? {} : { duration: audio.duration },
            transcript: entry.text,
            searchText: `${entry.title} ${entry.text} ${entry.role ?? ''}`.toLocaleLowerCase(),
          })
        }
      }
    }
    if (allowHistoryKinds.includes('music')) {
      for (const entry of musicHistory) {
        for (const audio of entry.audios) {
          const duration = durationLabel(audio.duration)
          items.push({
            key: `music:${entry.id}:${audio.url}`,
            kind: 'music',
            entryId: entry.id,
            title: entry.title || entry.prompt,
            detail: [tt('media.picker.music'), duration].filter(part => part !== '').join(' · '),
            url: audio.url,
            ...audio.duration === undefined ? {} : { duration: audio.duration },
            searchText: `${entry.title} ${entry.prompt} ${entry.lyrics ?? ''}`.toLocaleLowerCase(),
          })
        }
      }
    }
    return items
  }, [allowHistoryKinds, musicHistory, voiceHistory])

  const visibleItems = useMemo(() => {
    const query = pickerQuery.trim().toLocaleLowerCase()
    return historyItems.filter(item => (pickerKind === 'all' || item.kind === pickerKind) && (query === '' || item.searchText.includes(query)))
  }, [historyItems, pickerKind, pickerQuery])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      const handle = recorderRef.current
      if (handle !== null) stopRecorder(handle)
    }
  }, [])

  useEffect(() => {
    if (!pickerOpen) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setPickerOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [pickerOpen])

  useEffect(() => {
    if (!pickerOpen) return
    closeButtonRef.current?.focus()
  }, [pickerOpen])

  const stopRecorder = useCallback((handle: RecorderHandle): void => {
    window.clearInterval(handle.timer)
    try { handle.processor.disconnect() } catch { /* already disconnected */ }
    try { handle.source.disconnect() } catch { /* already disconnected */ }
    try { handle.sink.disconnect() } catch { /* already disconnected */ }
    for (const track of handle.stream.getTracks()) track.stop()
    void handle.context.close().catch(() => undefined)
  }, [])

  const finishRecording = useCallback(async (): Promise<void> => {
    const handle = recorderRef.current
    if (handle === null) return
    recorderRef.current = null
    stopRecorder(handle)
    setRecording(false)
    setElapsed(0)
    const total = handle.chunks.reduce((sum, chunk) => sum + chunk.length, 0)
    const duration = total / handle.sampleRate
    if (total === 0) {
      setError(tt('media.error.read'))
      return
    }
    if (duration < minRecordSeconds) {
      setError(tt('media.error.recordTooShort', { seconds: minRecordSeconds }))
      return
    }
    try {
      const trimmed = duration > maxRecordSeconds
        ? trimChunks(handle.chunks, Math.floor(maxRecordSeconds * handle.sampleRate))
        : handle.chunks
      const wav = encodePcmWav(trimmed, handle.sampleRate)
      const dataUrl = await blobToDataUrl(wav)
      if (!mountedRef.current) return
      const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
      onChange({
        dataUrl,
        name: `录音-${stamp}.wav`,
        bytes: wav.size,
        duration: Math.min(duration, maxRecordSeconds),
        sourceKind: 'recording',
      })
      setError(null)
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }, [maxRecordSeconds, minRecordSeconds, onChange, stopRecorder])

  const startRecording = useCallback(async (): Promise<void> => {
    if (recorderRef.current !== null) return
    setError(null)
    if (!canRecordAudio()) {
      setError(tt('media.error.micUnsupported'))
      return
    }
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch {
      setError(tt('media.error.micDenied'))
      return
    }
    const Ctor = audioContextCtor()
    if (Ctor === undefined) {
      for (const track of stream.getTracks()) track.stop()
      setError(tt('media.error.micUnsupported'))
      return
    }
    try {
      const context = new Ctor()
      const source = context.createMediaStreamSource(stream)
      const processor = context.createScriptProcessor(4096, 1, 1)
      const sink = context.createGain()
      sink.gain.value = 0
      const chunks: Float32Array[] = []
      processor.onaudioprocess = (event) => {
        chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)))
      }
      source.connect(processor)
      processor.connect(sink)
      sink.connect(context.destination)
      await context.resume().catch(() => undefined)
      const startedAt = Date.now()
      const timer = window.setInterval(() => {
        const seconds = (Date.now() - startedAt) / 1000
        setElapsed(seconds)
        if (seconds >= maxRecordSeconds) void finishRecording()
      }, 200)
      recorderRef.current = {
        stream, context, source, processor, sink, chunks, sampleRate: context.sampleRate, timer, startedAt,
      }
      setElapsed(0)
      setRecording(true)
    } catch (caught) {
      for (const track of stream.getTracks()) track.stop()
      setError(errorMessage(caught))
    }
  }, [finishRecording, maxRecordSeconds])

  const cancelRecording = (): void => {
    const handle = recorderRef.current
    if (handle === null) return
    recorderRef.current = null
    stopRecorder(handle)
    setRecording(false)
    setElapsed(0)
  }

  const readLocalFile = async (file: File): Promise<void> => {
    setError(null)
    if (!file.type.startsWith('audio/') && !/\.(wav|mp3|m4a|flac)$/i.test(file.name)) {
      setError(tt('media.error.audioOnly'))
      return
    }
    if (file.size > maxBytes) {
      setError(tt('media.error.tooLarge', { mb: Math.round(maxBytes / 1024 / 1024) }))
      return
    }
    try {
      onChange({
        dataUrl: await blobToDataUrl(file),
        name: file.name || tt('media.untitled'),
        bytes: file.size,
        sourceKind: 'local',
      })
    } catch {
      setError(tt('media.error.read'))
    }
  }

  const useHistoryItem = async (item: PickerItem): Promise<void> => {
    setError(null)
    setLoadingKey(item.key)
    try {
      const response = await fetch(item.url)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const blob = await response.blob()
      if (blob.size > maxBytes) {
        setError(tt('media.error.tooLarge', { mb: Math.round(maxBytes / 1024 / 1024) }))
        return
      }
      const extension = extensionForMime(blob.type || (item.kind === 'voice' ? 'audio/wav' : undefined))
      onChange({
        dataUrl: await blobToDataUrl(blob),
        name: `${item.title.replace(/[\\/:*?"<>|]+/g, ' ').trim() || tt('media.untitled')}.${extension}`,
        bytes: blob.size,
        ...item.duration === undefined ? {} : { duration: item.duration },
        ...item.transcript === undefined ? {} : { transcript: item.transcript },
        sourceEntryId: item.entryId,
        sourceKind: item.kind,
      })
      setPickerOpen(false)
      setPreviewUrl(null)
    } catch {
      setError(tt('media.error.read'))
    } finally {
      setLoadingKey(null)
    }
  }

  const onDrop = async (event: React.DragEvent<HTMLDivElement>): Promise<void> => {
    event.preventDefault()
    setDragOver(false)
    if (disabled) return
    const internal = event.dataTransfer.getData('application/x-dsh-imagegen-media')
    if (internal !== '') {
      const payload = historyPayload(internal)
      if (payload !== undefined) {
        const item = historyItems.find(row => row.kind === payload.kind && row.entryId === payload.id
          && (payload.kind === 'voice'
            ? row.key === `voice:${payload.id}:${payload.candidate ?? 1}` || row.key.startsWith(`voice:${payload.id}:`)
            : row.key.startsWith(`music:${payload.id}:`)))
        if (item !== undefined) {
          await useHistoryItem(item)
          return
        }
      }
      setError(tt('media.error.audioOnly'))
      return
    }
    const file = event.dataTransfer.files?.[0]
    if (file !== undefined) await readLocalFile(file)
  }

  const chooseKind = (kind: 'all' | 'voice' | 'music'): void => {
    setPickerKind(kind)
    setPreviewUrl(null)
  }

  const picker = pickerOpen && typeof document !== 'undefined' ? createPortal(
    <div className={css.overlay} role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setPickerOpen(false) }}>
      <div className={css.picker} role="dialog" aria-modal="true" aria-label={tt('media.picker.title')} data-media-picker="">
        <div className={css.pickerHeader}>
          <h3 className={css.pickerTitle}>{tt('media.picker.title')}</h3>
          <button ref={closeButtonRef} type="button" className={css.closeButton} onClick={() => setPickerOpen(false)} aria-label={tt('media.picker.close')}>×</button>
        </div>
        <input
          className={css.search}
          value={pickerQuery}
          onChange={event => setPickerQuery(event.target.value)}
          placeholder={tt('media.picker.search')}
          aria-label={tt('media.picker.search')}
        />
        {allowHistoryKinds.length > 1 ? (
          <div className={css.kindTabs} role="tablist" aria-label={tt('media.picker.kind')}>
            {PICKER_KINDS.map((kind, index) => (
              <button
                key={kind}
                type="button"
                role="tab"
                aria-selected={pickerKind === kind}
                tabIndex={tabIndexFor(pickerKind === kind)}
                className={css.kindTab}
                data-active={pickerKind === kind}
                onKeyDown={event => { onTablistKeyDown(event, { count: PICKER_KINDS.length, index, select: next => chooseKind(PICKER_KINDS[next]!) }) }}
                onClick={() => chooseKind(kind)}
              >
                {kind === 'all' ? tt('media.picker.all') : kind === 'voice' ? tt('media.picker.voice') : tt('media.picker.music')}
              </button>
            ))}
          </div>
        ) : null}
        {previewUrl !== null ? <audio controls preload="metadata" src={previewUrl} className={css.previewPlayer} /> : null}
        <div className={css.itemList}>
          {visibleItems.length === 0
            ? <div className={css.pickerEmpty}>{tt('media.picker.empty')}</div>
            : visibleItems.map(item => (
              <div key={item.key} className={css.item} data-kind={item.kind} data-media-item={item.key}>
                <button type="button" className={css.itemPreview} title={tt('media.picker.preview')} aria-label={tt('media.picker.preview')} data-media-preview="" onClick={() => setPreviewUrl(item.url)}>▶</button>
                <button type="button" className={css.itemMain} disabled={loadingKey !== null} data-media-item-main="" onClick={() => { void useHistoryItem(item) }}>
                  <span className={css.itemTitle}>{item.title}</span>
                  <span className={css.itemDetail}>{item.detail}</span>
                </button>
                <button type="button" className={css.useButton} disabled={loadingKey !== null} data-media-use="" onClick={() => { void useHistoryItem(item) }}>
                  {loadingKey === item.key ? tt('media.picker.loading') : tt('media.picker.use')}
                </button>
              </div>
            ))}
        </div>
      </div>
    </div>,
    document.body,
  ) : null

  return (
    <div className={css.wrap} data-media-slot="">
      <div
        className={css.slot}
        data-media-dropzone=""
        data-dragging={dragOver ? 'true' : undefined}
        data-ready={value !== null ? 'true' : undefined}
        data-recording={recording ? 'true' : undefined}
        onDragEnter={event => { if (disabled) return; event.preventDefault(); setDragOver(true) }}
        onDragOver={event => { if (disabled) return; event.preventDefault(); setDragOver(true) }}
        onDragLeave={event => { if (event.currentTarget.contains(event.relatedTarget as Node | null)) return; setDragOver(false) }}
        onDrop={event => { void onDrop(event) }}
      >
        {value === null ? (
          <div className={css.empty}>
            <div className={css.dropTitle}>{placeholder ?? tt('media.dropHere')}</div>
            <div className={css.hint}>{tt('media.dropHint')}</div>
          </div>
        ) : (
          <div className={css.selected}>
            <span className={css.waveGlyph} aria-hidden="true">▁▂▃▅▂▁</span>
            <div className={css.selectedMeta}>
              <div className={css.selectedName}>{value.name}</div>
              <div className={css.hint}>
                {tt(originKey(value.sourceKind))}
                {value.duration === undefined ? '' : ` · ${durationLabel(value.duration)}`}
                {value.bytes > 0 ? ` · ${(value.bytes / 1024 / 1024).toFixed(1)} MB` : ''}
                {value.transcript === undefined ? '' : ` · ${tt('media.transcriptReady')}`}
              </div>
            </div>
          </div>
        )}
        {value !== null ? <audio controls preload="metadata" src={value.dataUrl} className={css.player} /> : null}
        <div className={css.actions}>
          {allowHistory ? (
            <button type="button" className={css.actionButton} data-media-history-open="" disabled={disabled || recording} onClick={() => { setError(null); setPickerOpen(true); setPreviewUrl(null) }}>
              {tt('media.selectHistory')}
            </button>
          ) : null}
          {allowRecord ? (
            <button type="button" className={css.actionButton} data-media-record="" data-active={recording} disabled={disabled} onClick={() => { if (recording) void finishRecording(); else void startRecording() }}>
              {recording ? tt('media.recordStop') : tt('media.record')}
            </button>
          ) : null}
          <button type="button" className={css.textButton} data-media-local="" disabled={disabled || recording} onClick={() => { setError(null); fileInputRef.current?.click() }}>
            {tt('media.localFallback')}
          </button>
          {value !== null ? (
            <button type="button" className={css.textButton} data-media-remove="" disabled={disabled || recording} onClick={() => { setError(null); onChange(null) }}>
              {tt('media.remove')}
            </button>
          ) : null}
          <input
            ref={fileInputRef}
            type="file"
            accept={accept}
            hidden
            onChange={event => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file !== undefined) void readLocalFile(file)
            }}
          />
        </div>
        {recording ? (
          <div className={css.recordingRow} role="status">
            <span className={css.recordingDot} aria-hidden="true" />
            <span>{tt('media.recording', { time: elapsed.toFixed(1) })}</span>
            <span className={css.recordingBars} aria-hidden="true">{Array.from({ length: 9 }, (_, index) => <i key={index} />)}</span>
            <button type="button" className={css.textButton} onClick={cancelRecording}>{tt('voice.action.cancelEdit')}</button>
          </div>
        ) : null}
        {error !== null ? <div className={css.error} role="alert">{error}</div> : null}
      </div>
      {picker}
    </div>
  )
}

function trimChunks(chunks: readonly Float32Array[], maxSamples: number): Float32Array[] {
  const trimmed: Float32Array[] = []
  let remaining = maxSamples
  for (const chunk of chunks) {
    if (remaining <= 0) break
    const take = Math.min(chunk.length, remaining)
    trimmed.push(chunk.subarray(0, take))
    remaining -= take
  }
  return trimmed
}
