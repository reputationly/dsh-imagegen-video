/**
 * Browser-side microphone capture helpers.
 *
 * The host's speech endpoints accept WAV / MP3 / M4A / FLAC, not the WebM
 * stream a MediaRecorder produces. Capturing PCM through an AudioContext and
 * writing a small 16-bit mono WAV keeps the result directly usable by every
 * existing voice route (clone upload, music reference) without a new
 * server-side transcoding step.
 */

/** Down-mix collected PCM buffers to one 16-bit mono PCM WAV blob. */
export function encodePcmWav(chunks: readonly Float32Array[], sampleRate: number): Blob {
  const samples = chunks.reduce((total, chunk) => total + chunk.length, 0)
  const buffer = new ArrayBuffer(44 + samples * 2)
  const view = new DataView(buffer)
  const writeAscii = (offset: number, value: string): void => {
    for (let index = 0; index < value.length; index++) view.setUint8(offset + index, value.charCodeAt(index))
  }
  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + samples * 2, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(36, 'data')
  view.setUint32(40, samples * 2, true)
  let offset = 44
  for (const chunk of chunks) {
    for (let index = 0; index < chunk.length; index++) {
      const sample = Math.max(-1, Math.min(1, chunk[index] ?? 0))
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true)
      offset += 2
    }
  }
  return new Blob([buffer], { type: 'audio/wav' })
}

/** Whether this WebView can capture from a microphone into our WAV path. */
export function canRecordAudio(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
  const Candidate = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  const processorAvailable = Candidate !== undefined && typeof (Candidate.prototype as { createScriptProcessor?: unknown }).createScriptProcessor === 'function'
  return typeof navigator.mediaDevices?.getUserMedia === 'function' && processorAvailable
}
