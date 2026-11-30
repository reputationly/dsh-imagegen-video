/**
 * A small WebAudio synth for playing the ABC score itself.
 *
 * No soundfont and nothing downloaded: two oscillator voices are enough to
 * hear the writing. The vocal voice is a soft sustained tone, the
 * instrumental voice a plucked decaying one. The AudioContext clock is the
 * only clock — the cursor and the sounding-note marks follow it exactly, so
 * what is marked is what is heard.
 */

export interface SynthNote {
  /** MIDI pitch 0-127. */
  pitch: number
  /** Start in score seconds. */
  start: number
  /** Duration in score seconds. */
  duration: number
  /** 'vocal' sustains, anything else is plucked. */
  voice: 'vocal' | 'ins'
}

function midiToHz(pitch: number): number {
  return 440 * Math.pow(2, (pitch - 69) / 12)
}

const PEAK = 0.16

export class ScoreSynth {
  private ctx: AudioContext | null = null
  private master: GainNode | null = null
  private timer: number | null = null
  private startedAt = 0
  private notes: SynthNote[] = []
  private endTimer: number | null = null
  /** Fires when playback reaches the end of the score or stop() is called. */
  onEnded: (() => void) | null = null
  /** Fires at animation-frame rate while playing with the synth clock in score seconds. */
  onTick: ((seconds: number) => void) | null = null
  private frame = 0

  /** Whether the synth is currently sounding. */
  get playing(): boolean {
    return this.timer !== null
  }

  /** The current playback position in score seconds, or 0 when stopped. */
  clock(): number {
    if (this.ctx === null || this.timer === null) return 0
    return Math.max(0, this.ctx.currentTime - this.startedAt)
  }

  /**
   * Play `notes` from `fromSeconds` (score time). Any previous playback stops.
   * Notes earlier than `fromSeconds` sound only for their remaining tail.
   */
  play(notes: readonly SynthNote[], fromSeconds = 0): void {
    this.stop(false)
    if (this.ctx === null) {
      this.ctx = new AudioContext()
      const comp = this.ctx.createDynamicsCompressor()
      comp.threshold.value = -20
      comp.ratio.value = 8
      comp.connect(this.ctx.destination)
      this.master = this.ctx.createGain()
      this.master.gain.value = 1
      this.master.connect(comp)
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume()
    this.notes = [...notes].sort((a, b) => a.start - b.start)
    this.startedAt = this.ctx.currentTime - fromSeconds
    for (const note of this.notes) {
      const remaining = note.start + note.duration - fromSeconds
      if (remaining <= 0.02) continue
      this.voice(note, Math.max(0, note.start - fromSeconds), remaining)
    }
    const total = this.notes.reduce((end, n) => Math.max(end, n.start + n.duration), 0) - fromSeconds
    if (Number.isFinite(total) && total > 0) {
      this.endTimer = window.setTimeout(() => { this.stop() }, total * 1000 + 250)
    }
    this.timer = 1 // marks playing; the scheduler is rAF-driven
    const tick = (): void => {
      if (this.timer === null) return
      this.onTick?.(this.clock())
      this.frame = requestAnimationFrame(tick)
    }
    this.frame = requestAnimationFrame(tick)
  }

  /** Stop all sound. `notify` controls whether onEnded fires (it never fires from a restart). */
  stop(notify = true): void {
    if (this.timer === null) return
    this.timer = null
    cancelAnimationFrame(this.frame)
    if (this.endTimer !== null) {
      window.clearTimeout(this.endTimer)
      this.endTimer = null
    }
    if (this.master !== null && this.ctx !== null) {
      // A fast master fade stops every scheduled voice without tracking nodes.
      const now = this.ctx.currentTime
      this.master.gain.cancelScheduledValues(now)
      this.master.gain.setValueAtTime(this.master.gain.value, now)
      this.master.gain.linearRampToValueAtTime(0, now + 0.08)
      const master = this.master
      window.setTimeout(() => { master.disconnect() }, 200)
      this.master = null
      this.ctx = null
    }
    if (notify) this.onEnded?.()
  }

  private voice(note: SynthNote, delay: number, duration: number): void {
    if (this.ctx === null || this.master === null) return
    const ctx = this.ctx
    const at = ctx.currentTime + delay
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.frequency.value = midiToHz(note.pitch)
    if (note.voice === 'vocal') {
      // Soft sustained tone: sine with a slow attack and a release tail.
      osc.type = 'sine'
      gain.gain.setValueAtTime(0, at)
      gain.gain.linearRampToValueAtTime(PEAK, at + Math.min(0.09, duration / 3))
      gain.gain.setValueAtTime(PEAK, at + Math.max(0.02, duration - 0.12))
      gain.gain.linearRampToValueAtTime(0, at + duration + 0.1)
    } else {
      // Plucked decay: triangle with a fast attack and an exponential decay.
      osc.type = 'triangle'
      gain.gain.setValueAtTime(0, at)
      gain.gain.linearRampToValueAtTime(PEAK * 0.9, at + 0.012)
      gain.gain.exponentialRampToValueAtTime(0.001, at + Math.max(duration, 0.35))
    }
    osc.connect(gain)
    gain.connect(this.master)
    osc.start(at)
    osc.stop(at + duration + 0.5)
  }
}
