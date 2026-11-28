/**
 * Music workbench: the first music play mode (写歌).
 *
 * The panel deliberately exposes intent and cost, never a model picker. The
 * host routing layer chooses the engine from tier + precision controls; the UI
 * only explains the price and capability consequences of that route.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ImageGenApi } from './api.ts'
import { errorMessage, tt } from './helpers.ts'
import type { MusicGenerateRequest, MusicHistoryEntry, MusicPlay, MusicTaskSummary, MusicTier } from '../protocol.ts'
import { alternateMusicRequest, formatPriceCny, lyricUnits, MUSIC2_LYRIC_UNITS_MAX, routeMusic } from '../music-model-catalog.ts'
import css from './music-panel.module.css'

const POLL_INTERVAL_MS = 5_000
const LYRIC_SEGMENTS = ['Intro', 'Verse', 'Chorus', 'Bridge', 'Outro'] as const

function elapsedSeconds(task: MusicTaskSummary, now: number): number {
  const start = task.status === 'running' && task.startedAt !== undefined ? task.startedAt : task.createdAt
  return Math.max(0, Math.floor((now - start) / 1000))
}

interface MusicPanelProps {
  api: ImageGenApi
  active?: boolean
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

function routeReason(model: string, precise: boolean): string {
  if (model === 'minimax-music3') return tt('music.route.master')
  if (model === 'ace-step') return precise ? tt('music.route.precise') : tt('music.route.cover')
  return tt('music.route.standard')
}

export function MusicPanel({ api, active = true }: MusicPanelProps) {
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

  const draft = useMemo<MusicGenerateRequest>(() => {
    const durationSeconds = numericInput(duration)
    return {
      play,
      tier: play === 'instrumental' ? undefined : tier,
      prompt: prompt.trim(),
      ...play === 'instrumental' ? {} : { lyrics },
      ...instrumental || play === 'instrumental' ? { instrumental: true } : {},
      ...durationSeconds === undefined ? {} : { durationSeconds, durationMode: tier === 'master' ? 'flexible' as const : exactDuration ? 'exact' as const : 'flexible' as const },
      ...tier === 'master' || numericInput(bpm) === undefined ? {} : { bpm: numericInput(bpm) },
      ...tier === 'master' || keyScale.trim() === '' ? {} : { keyScale: keyScale.trim() },
      ...tier === 'master' || vocalLanguage.trim() === '' ? {} : { vocalLanguage: vocalLanguage.trim() },
      ...numericInput(seed) === undefined ? {} : { seed: Math.trunc(numericInput(seed) ?? 0) },
    }
  }, [play, tier, prompt, lyrics, instrumental, duration, exactDuration, bpm, keyScale, vocalLanguage, seed])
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

  const selected = history.find(entry => entry.id === selectedId) ?? history[0]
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
      const answer = await api.musicWriteLyrics({ topic: prompt.trim(), style: prompt.trim(), language: vocalLanguage.trim() || '中文' })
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
    if (tier === 'master' && lyrics.trim() === '') {
      // The master route cannot accept an empty lyric sheet. Rather than turning
      // a routing constraint into a dead-end error, draft the lyrics first and
      // stop before payment so the user can read and edit them.
      await writeLyrics(true)
      return
    }
    if (tier === 'master' && !window.confirm(tt('music.confirm.master', { price: formatPriceCny(route.priceCny) }))) return
    setBusy(true)
    setError(null)
    try {
      await api.musicTaskSubmit(draft)
      await refreshTasks()
    } catch (cause) {
      setError(errorMessage(cause))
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
    setTier(request.tier ?? 'standard')
    setPrompt(request.prompt)
    setLyrics(request.lyrics ?? '')
    setInstrumental(request.instrumental === true)
    setDuration(request.durationSeconds === undefined ? '' : String(request.durationSeconds))
    setExactDuration(request.durationMode !== 'flexible')
    setBpm(request.bpm === undefined ? '' : String(request.bpm))
    setKeyScale(request.keyScale ?? '')
    setVocalLanguage(request.vocalLanguage ?? '')
    setSeed(request.seed === undefined ? '' : String(request.seed))
    setError(null)
  }
  const removeEntry = async (id: string): Promise<void> => {
    try { setHistory(await api.musicHistoryRemove(id)) } catch (cause) { setError(errorMessage(cause)) }
  }
  const clearHistory = async (): Promise<void> => {
    if (!window.confirm(tt('music.confirm.clear'))) return
    try { setHistory(await api.musicHistoryClear()); setSelectedId(null) } catch (cause) { setError(errorMessage(cause)) }
  }

  const modes = [
    { id: 'song', name: tt('music.mode.song'), hint: tt('music.mode.songHint'), enabled: true },
    { id: 'instrumental', name: tt('music.mode.instrumental'), hint: tt('music.mode.instrumentalHint'), enabled: true },
    { id: 'cover', name: tt('music.mode.cover'), hint: tt('music.mode.comingHint'), enabled: false },
    { id: 'score', name: tt('music.mode.score'), hint: tt('music.mode.comingHint'), enabled: false },
  ]

  return (
    <div className={css.workspace} data-music-workspace="">
      <nav className={css.modeRail} aria-label={tt('music.nav')}> 
        <h2 className={css.railTitle}>{tt('music.nav')}</h2>
        {modes.map(mode => (
          <button key={mode.id} type="button" className={css.modeButton} data-active={mode.id === play ? 'true' : undefined} disabled={!mode.enabled} title={mode.enabled ? mode.hint : tt('music.mode.coming')} onClick={() => { if (mode.enabled) setPlay(mode.id as MusicPlay) }}>
            <span className={css.modeName}>{mode.name}</span>
            <span className={css.modeHint}>{mode.hint}</span>
          </button>
        ))}
      </nav>

      <section className={css.composer} aria-label={tt('music.composer')}>
        <div className={css.composerScroll}>
          <div className={css.titleBlock}>
            <h2 className={css.title}>{play === 'instrumental' ? tt('music.title.instrumental') : tt('music.title')}</h2>
            <p className={css.subtitle}>{play === 'instrumental' ? tt('music.subtitle.instrumental') : tt('music.subtitle')}</p>
          </div>

          <div className={css.field}>
            <div className={css.labelRow}><label className={css.label} htmlFor="music-prompt">{tt('music.prompt.label')}</label></div>
            <textarea id="music-prompt" className={`${css.textarea} ${css.promptBox}`} value={prompt} onChange={event => { setPrompt(event.target.value) }} placeholder={play === 'instrumental' ? tt('music.prompt.instrumentalPlaceholder') : tt('music.prompt.placeholder')} />
          </div>

          {play === 'song' ? (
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

          {play === 'song' ? (
          <div className={css.field}>
            <div className={css.label}>{tt('music.tier.label')}</div>
            <div className={css.tierGrid} role="radiogroup" aria-label={tt('music.tier.label')}>
              <button type="button" className={css.tierCard} data-active={tier === 'standard' ? 'true' : undefined} onClick={() => { setTier('standard') }}>
                <span className={css.tierName}><span>{tt('music.tier.standard')}</span><span className={css.tierPrice}>¥0.12</span></span>
                <span className={css.tierHint}>{tt('music.tier.standardHint')}</span>
              </button>
              <button type="button" className={css.tierCard} data-active={tier === 'master' ? 'true' : undefined} onClick={() => { setTier('master'); setInstrumental(false) }}>
                <span className={css.tierName}><span>{tt('music.tier.master')}</span><span className={css.tierPrice}>¥3</span></span>
                <span className={css.tierHint}>{tt('music.tier.masterHint')}</span>
              </button>
            </div>
          </div>
          ) : null}

          {play === 'song' ? (
          <label className={css.checkRow}>
            <input type="checkbox" checked={instrumental} disabled={tier === 'master'} onChange={event => { setInstrumental(event.target.checked) }} />
            <span>{tt('music.instrumental')}</span>
          </label>
          ) : null}

          <details className={css.advanced}>
            <summary>{tt('music.advanced')}</summary>
            <div className={css.advancedGrid}>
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
                <input className={css.input} value={vocalLanguage} disabled={tier === 'master'} onChange={event => { setVocalLanguage(event.target.value) }} placeholder={tt('music.languagePlaceholder')} />
              </div>
              <div className={css.field}>
                <label className={css.label}>{tt('music.seed')}</label>
                <input className={css.input} inputMode="numeric" value={seed} onChange={event => { setSeed(event.target.value) }} placeholder={tt('music.seedPlaceholder')} />
              </div>
            </div>
            {duration.trim() !== '' && tier !== 'master' ? (
              <label className={`${css.checkRow} ${css.spacedTop}`}>
                <input type="checkbox" checked={exactDuration} onChange={event => { setExactDuration(event.target.checked) }} />
                <span>{tt('music.durationExact')}</span>
              </label>
            ) : null}
            <div className={`${css.hint} ${css.hintSpaced}`}>{tier === 'master' ? tt('music.masterAdvancedHint') : tt('music.advancedHint')}</div>
          </details>

          <div className={css.priceBox} role="status">
            <span className={css.priceLine}>{tt('music.price.estimated', { price: formatPriceCny(route.priceCny) })}</span>
            <span className={css.priceReason}>{routeReason(route.model, route.precise)}</span>
          </div>

          {notice !== null ? <div className={css.notice} role="status">{notice}</div> : null}
          {error !== null ? <div className={css.error} role="alert">{error}</div> : null}
        </div>
        <footer className={css.composerFooter}>
          <button type="button" className={css.submit} disabled={busy || prompt.trim() === ''} onClick={() => { void submit() }}>
            {busy ? tt('music.submitting') : tt(play === 'instrumental' ? 'music.submit.instrumental' : 'music.submit', { price: formatPriceCny(route.priceCny) })}
          </button>
        </footer>
      </section>

      <section className={css.stage} aria-label={tt('music.results')}>
        <div className={css.nowPlaying}>
          {liveTask !== undefined && (liveTask.status === 'queued' || liveTask.status === 'running' || liveTask.status === 'failed') ? (
            <div className={css.taskCard}>
              <div className={css.taskTop}>
                <span className={css.taskTitle}>{tt('music.task.title')}</span>
                <span className={css.taskStatus}>{statusLabel(liveTask.status)}</span>
              </div>
              <div className={css.taskMeta}>
                <span>{liveTask.status === 'queued' ? tt('music.stage.queued') : liveTask.status === 'running' ? tt('music.stage.polling') : tt('music.stage.finished')}</span>
                <span>{tt('music.elapsed', { seconds: elapsedSeconds(liveTask, now) })}</span>
                {liveTask.request.priceCny === undefined ? null : <span>{formatPriceCny(liveTask.request.priceCny)}</span>}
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
                    if (window.confirm(tt('music.confirm.alternate', { price: formatPriceCny(alternate.priceCny) }))) void retryTask(liveTask.id, true)
                  }}>{tt('music.retryAlternate', { price: formatPriceCny(alternate.priceCny) })}</button>
                })() : null}
              </div>
            </div>
          ) : null}

          {unsavedCompletedTask !== undefined ? (
            <div className={css.taskCard} data-unsaved="true">
              <div className={css.taskTop}>
                <span className={css.taskTitle}>{tt('music.task.unsavedTitle')}</span>
                <span className={css.taskStatus}>{statusLabel(unsavedCompletedTask.status)}</span>
              </div>
              <div className={`${css.warning} ${css.spacedTop}`}>{tt('music.task.unsavedHint')}{unsavedCompletedTask.resultHistoryError === undefined ? '' : ` ${unsavedCompletedTask.resultHistoryError}`}</div>
              <audio controls preload="metadata" src={unsavedCompletedTask.resultAudio?.url} className={css.unsavedAudio} />
              <div className={css.taskActions}>
                <a className={css.smallButton} href={unsavedCompletedTask.resultAudio?.url} download>{tt('music.download')}</a>
              </div>
            </div>
          ) : null}

          {selected !== undefined ? (
            <>
              <div className={css.hero}>
                <div>
                  <div className={css.heroKicker}>{tt('music.nowPlaying')}</div>
                  <h2 className={css.heroTitle}>{selected.title}</h2>
                  <div className={css.heroMeta}>{formatTime(selected.createdAt)}{selected.priceCny === undefined ? '' : ` · ${formatPriceCny(selected.priceCny)}`}</div>
                </div>
                {selected.audios[0] !== undefined ? <audio controls preload="metadata" src={selected.audios[0].url} /> : null}
              </div>
              {selected.lyrics === undefined ? null : (
                <details className={css.detailCard} open>
                  <summary>{tt('music.lyrics.detail')}</summary>
                  <pre>{selected.lyrics}</pre>
                </details>
              )}
              <details className={css.detailCard}>
                <summary>{tt('music.details')}</summary>
                <pre>{JSON.stringify({
                  prompt: selected.prompt,
                  lyrics: selected.lyrics,
                  instrumental: selected.instrumental,
                  durationSeconds: selected.durationSeconds,
                  bpm: selected.bpm,
                  keyScale: selected.keyScale,
                  vocalLanguage: selected.vocalLanguage,
                  seed: selected.seed,
                  tier: selected.tier,
                  route: selected.model,
                  priceCny: selected.priceCny,
                  upstreamTaskId: selected.upstreamTaskId,
                }, null, 2)}</pre>
              </details>
              {selected.scoreAbc !== undefined ? (
                <details className={css.detailCard}>
                  <summary>{tt('music.score')}</summary>
                  <div className={css.detailActions}>
                    <a className={css.smallButton} href={`data:text/plain;charset=utf-8,${encodeURIComponent(selected.scoreAbc)}`} download={`${selected.title || 'music-score'}.abc`}>{tt('music.scoreDownload')}</a>
                  </div>
                  <pre>{selected.scoreAbc}</pre>
                </details>
              ) : null}
            </>
          ) : (
            <>
              <div className={`${css.hero} ${css.emptyHero}`}>
                <div className={css.emptyIcon}>♪</div>
                <h2 className={css.heroTitle}>{tt('music.empty.title')}</h2>
                <div className={css.emptyText}>{tt('music.empty.hint')}</div>
              </div>
              <div className={css.guideGrid} aria-label={tt('music.empty.guide')}>
                {(['one', 'two', 'three'] as const).map(step => (
                  <div key={step} className={css.guideCard}>
                    <span className={css.guideStep}>{tt(`music.empty.step.${step}`)}</span>
                    <span className={css.guideText}>{tt(`music.empty.step.${step}.text`)}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        <aside className={css.historyPane} aria-label={tt('music.history')}>
          <div className={css.historyHeader}>
            <div><h3 className={css.historyTitle}>{tt('music.history')}</h3><span className={css.historyCount}>{tt('music.historyCount', { count: history.length })}</span></div>
            {history.length > 0 ? <button type="button" className={css.smallButton} onClick={() => { void clearHistory() }}>{tt('music.clear')}</button> : null}
          </div>
          <div className={css.historyList}>
            {history.length === 0 ? <div className={css.historyEmpty}>{tt('music.historyEmpty')}</div> : history.map(entry => (
              <article key={entry.id} className={css.historyCard} data-selected={selected?.id === entry.id ? 'true' : undefined}>
                <button type="button" className={css.historyName} onClick={() => { setSelectedId(entry.id) }}>{entry.title}</button>
                <div className={css.historyMeta}>
                  <span>{formatTime(entry.createdAt)}</span>
                  {entry.priceCny === undefined ? null : <span>{formatPriceCny(entry.priceCny)}</span>}
                  {entry.scoreAbc === undefined ? null : <span>{tt('music.hasScore')}</span>}
                </div>
                {entry.audios[0] !== undefined ? <audio controls preload="none" src={entry.audios[0].url} /> : null}
                <div className={css.historyActions}>
                  {entry.audios[0] !== undefined ? <a className={css.smallButton} href={entry.audios[0].url} download>{tt('music.download')}</a> : null}
                  <button type="button" className={css.smallButton} onClick={() => { void removeEntry(entry.id) }}>{tt('music.delete')}</button>
                </div>
              </article>
            ))}
          </div>
        </aside>
      </section>
    </div>
  )
}
