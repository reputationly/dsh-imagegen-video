/**
 * The music workbench's own audio player: one hidden `<audio>` element driven
 * by React — a round play/pause button, a seekable progress bar and the time —
 * instead of the native controls. The bar is a real slider: pointer seeks, the
 * arrow keys step five seconds, and space or enter toggles playback when it
 * has focus. Lyrics and the score read the same clock through the hook's
 * return value, which is why the state lives here and not in the element.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { Pause, Play } from 'lucide-react'
import { tt } from './helpers.ts'
import css from './music-panel.module.css'

export interface AudioPlayer {
  audioRef: (element: HTMLAudioElement | null) => void
  playing: boolean
  currentTime: number
  duration: number | undefined
  toggle: () => void
  play: () => void
  pause: () => void
  seek: (seconds: number) => void
}

function clampTime(value: number, duration: number | undefined): number {
  if (duration === undefined || !Number.isFinite(duration)) return Math.max(0, value)
  return Math.min(Math.max(0, value), duration)
}

/**
 * Playback state for one audio URL. Changing `src` pauses and rewinds: the
 * player never keeps playing the previous entry underneath a new selection.
 */
export function useAudioPlayer(src: string | undefined): AudioPlayer {
  const elementRef = useRef<HTMLAudioElement | null>(null)
  const [playing, setPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState<number | undefined>(undefined)

  useEffect(() => {
    const element = elementRef.current
    if (element !== null) element.pause()
    setPlaying(false)
    setCurrentTime(0)
    setDuration(undefined)
  }, [src])

  // Ten updates a second: smooth enough for the karaoke line and the score
  // cursor, cheap enough to re-render the panel on every tick.
  useEffect(() => {
    if (!playing) return
    let frame = 0
    let last = -1
    const tick = (): void => {
      const element = elementRef.current
      if (element !== null) {
        const now = Math.floor(element.currentTime * 10) / 10
        if (now !== last) {
          last = now
          setCurrentTime(element.currentTime)
        }
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing])

  const toggle = useCallback(() => {
    const element = elementRef.current
    if (element === null) return
    if (element.paused) {
      void element.play().then(() => setPlaying(true)).catch(() => setPlaying(false))
    } else {
      element.pause()
      setPlaying(false)
      setCurrentTime(element.currentTime)
    }
  }, [])

  const seek = useCallback((seconds: number) => {
    const element = elementRef.current
    if (element === null) return
    const target = clampTime(seconds, Number.isFinite(element.duration) ? element.duration : undefined)
    element.currentTime = target
    setCurrentTime(target)
  }, [])

  const play = useCallback(() => {
    const element = elementRef.current
    if (element === null) return
    if (element.paused) {
      void element.play().then(() => setPlaying(true)).catch(() => setPlaying(false))
    }
  }, [])

  const pause = useCallback(() => {
    const element = elementRef.current
    if (element === null) return
    element.pause()
    setPlaying(false)
    setCurrentTime(element.currentTime)
  }, [])

  return {
    audioRef: useCallback((element: HTMLAudioElement | null) => {
      if (elementRef.current !== null && elementRef.current !== element) {
        elementRef.current.pause()
      }
      elementRef.current = element
      if (element !== null) {
        element.onloadedmetadata = () => {
          if (Number.isFinite(element.duration)) setDuration(element.duration)
        }
        element.onended = () => {
          setPlaying(false)
          setCurrentTime(0)
        }
      }
    }, []),
    playing,
    currentTime,
    duration,
    toggle,
    play,
    pause,
    seek,
  }
}

export function formatPlaybackTime(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds)) return '--:--'
  const whole = Math.max(0, Math.floor(seconds))
  const minutes = Math.floor(whole / 60)
  const rest = whole % 60
  return `${minutes}:${String(rest).padStart(2, '0')}`
}

/** The visible bar: play/pause, seek slider, elapsed / total. */
export function PlayerBar({ player, compact = false }: { player: AudioPlayer; compact?: boolean }) {
  const barRef = useRef<HTMLDivElement | null>(null)
  const progress = player.duration !== undefined && player.duration > 0
    ? Math.min(1, player.currentTime / player.duration)
    : 0

  const seekFromClientX = useCallback((clientX: number) => {
    const bar = barRef.current
    if (bar === null || player.duration === undefined) return
    const rect = bar.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
    player.seek(ratio * player.duration)
  }, [player])

  const onPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    // Best-effort: capture lets a drag keep seeking outside the bar, but a
    // synthetic or already-released pointer has nothing to capture, and the
    // throw must not eat the seek itself.
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch {}
    seekFromClientX(event.clientX)
  }, [seekFromClientX])

  const onPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.buttons === 0) return
    seekFromClientX(event.clientX)
  }, [seekFromClientX])

  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      player.seek(player.currentTime - 5)
      event.preventDefault()
    } else if (event.key === 'ArrowRight') {
      player.seek(player.currentTime + 5)
      event.preventDefault()
    } else if (event.key === ' ' || event.key === 'Enter') {
      player.toggle()
      event.preventDefault()
    }
  }, [player])

  return (
    <div className={compact ? `${css.player} ${css.playerCompact}` : css.player} data-music-player="">
      <button
        type="button"
        className={css.playButton}
        onClick={player.toggle}
        aria-label={player.playing ? tt('music.player.pause') : tt('music.player.play')}
      >
        {player.playing ? <Pause size={compact ? 13 : 15} /> : <Play size={compact ? 13 : 15} />}
      </button>
      <div
        ref={barRef}
        className={css.playerTrack}
        role="slider"
        tabIndex={0}
        aria-label={tt('music.player.seek')}
        aria-valuemin={0}
        aria-valuemax={player.duration === undefined ? 0 : Math.round(player.duration)}
        aria-valuenow={Math.round(player.currentTime)}
        aria-valuetext={`${formatPlaybackTime(player.currentTime)} / ${formatPlaybackTime(player.duration)}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onKeyDown={onKeyDown}
      >
        <div className={css.playerFill} style={{ width: `${progress * 100}%` }} />
      </div>
      <span className={css.playerTime}>
        {formatPlaybackTime(player.currentTime)}
        {' / '}
        {formatPlaybackTime(player.duration)}
      </span>
    </div>
  )
}

/** A self-contained player for surfaces that share nothing with the hero (the unsaved-result card). */
export function InlinePlayer({ src, compact = false }: { src: string | undefined; compact?: boolean }) {
  const player = useAudioPlayer(src)
  return (
    <>
      <audio ref={player.audioRef} preload="metadata" src={src} style={{ display: 'none' }} />
      <PlayerBar player={player} compact={compact} />
    </>
  )
}
