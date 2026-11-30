/**
 * Browser-side audio preparation for lyric alignment: decode the song with
 * the platform decoders, resample offline to the recognizer's 16 kHz mono,
 * and cut WAV chunks the provider's byte and duration limits accept.
 */

const TARGET_RATE = 16000
/** 110 s chunks at a 108 s stride: a two-second overlap, 3.52 MB per WAV. */
const CHUNK_SECONDS = 110
const STRIDE_SECONDS = 108

function wavBytes(samples: Float32Array): Uint8Array {
  const bytes = new ArrayBuffer(44 + samples.length * 2)
  const view = new DataView(bytes)
  const write = (offset: number, text: string): void => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)) }
  write(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  write(8, 'WAVE')
  write(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, TARGET_RATE, true)
  view.setUint32(28, TARGET_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  write(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true)
  }
  return new Uint8Array(bytes)
}

function base64Of(bytes: Uint8Array): string {
  let binary = ''
  const slice = 0x8000
  for (let offset = 0; offset < bytes.length; offset += slice) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + slice))
  }
  return btoa(binary)
}

/**
 * Decode one served audio file into recognition-ready WAV chunks.
 * @param url - the same URL the player element reads.
 * @returns overlapping chunks with absolute offsets in the song.
 */
export async function captureLyricChunks(url: string): Promise<{ offsetSeconds: number; durationSeconds: number; wavBase64: string }[]> {
  const response = await fetch(url)
  const encoded = await response.arrayBuffer()
  const decodeContext = new AudioContext()
  let decoded: AudioBuffer
  try {
    decoded = await decodeContext.decodeAudioData(encoded)
  } finally {
    void decodeContext.close()
  }
  const frames = Math.ceil(decoded.duration * TARGET_RATE)
  const offline = new OfflineAudioContext(1, frames, TARGET_RATE)
  const source = offline.createBufferSource()
  source.buffer = decoded
  source.connect(offline.destination)
  source.start()
  const rendered = await offline.startRendering()
  const mono = rendered.getChannelData(0)
  const chunks: { offsetSeconds: number; durationSeconds: number; wavBase64: string }[] = []
  const strideSamples = STRIDE_SECONDS * TARGET_RATE
  const chunkSamples = CHUNK_SECONDS * TARGET_RATE
  for (let offset = 0; offset < mono.length; offset += strideSamples) {
    const slice = mono.slice(offset, Math.min(mono.length, offset + chunkSamples))
    chunks.push({ offsetSeconds: offset / TARGET_RATE, durationSeconds: slice.length / TARGET_RATE, wavBase64: base64Of(wavBytes(slice)) })
    if (offset + chunkSamples >= mono.length) break
  }
  return chunks
}
