/**
 * Offline smoke suite for the music workbench host pipeline.
 *
 * A local HTTP server plays the gateway task API; no real money, network, or
 * model is involved. The checks pin the product-critical contracts: hidden
 * routing, inverted provider field shapes, persistence, score propagation and
 * restart reattachment.
 */
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCheckHarness } from './lib/check-harness.mjs'

const root = new URL('../', import.meta.url)
const results = []
const check = createCheckHarness({ results })
const MP3 = Buffer.from('4944330300000000000f0000000000000000', 'hex')

/** A tiny PCM WAV with a real RIFF header, for the flash duration fallback. */
function pcmWav(seconds = 1.5) {
  const sampleRate = 48000
  const channels = 2
  const dataSize = Math.round(seconds * sampleRate) * channels * 2
  const bytes = Buffer.alloc(44 + dataSize)
  bytes.write('RIFF', 0, 'ascii'); bytes.writeUInt32LE(36 + dataSize, 4); bytes.write('WAVE', 8, 'ascii')
  bytes.write('fmt ', 12, 'ascii'); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(channels, 22)
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * channels * 2, 28); bytes.writeUInt16LE(channels * 2, 32); bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36, 'ascii'); bytes.writeUInt32LE(dataSize, 32 + 8)
  return bytes
}

function startUpstream() {
  const state = { submits: [], polls: [], downloads: [], script: null }
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'POST' && url.pathname === '/v1/videos') {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        state.submits.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'music-task-1', status: 'queued' }))
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/v1/videos/music-task-1') {
      state.polls.push({ authorization: req.headers.authorization })
      res.writeHead(200, { 'content-type': 'application/json' })
      if (state.terminalFailure) {
        res.end(JSON.stringify({ id: 'music-task-1', status: 'failed', error: 'upstream synthesis failed' }))
        return
      }
      res.end(JSON.stringify({
        id: 'music-task-1',
        status: 'succeeded',
        metadata: {
          url: `http://127.0.0.1:${server.address().port}/song.mp3`,
          score_abc: 'X:1\\nT:Smoke\\nM:4/4\\nK:C\\nC D E F|',
          duration: 30,
        },
      }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/song.mp3') {
      state.downloads.push({ authorization: req.headers.authorization })
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(MP3.length) })
      res.end(MP3)
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ state, base: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise(done => server.close(done)) }))
  })
}

const dataRoot = mkdtempSync(join(tmpdir(), 'dsh-music-smoke-'))
process.env.DSH_HOME = dataRoot
const host = await import(new URL('lib/index.js', root).href)

await check('M1 hidden routing picks one engine by intent and price, with no silent upgrade', async () => {
  const standard = host.routeMusic({ play: 'song', tier: 'standard', prompt: '温柔中文流行', lyrics: '[Verse]\n晚风吹过' })
  assert.equal(standard.model, 'music2')
  assert.equal(standard.priceCny, 0.12)
  const japaneseSong = host.routeMusic({ play: 'song', tier: 'standard', prompt: 'city pop', lyrics: '', vocalLanguage: 'ja' })
  assert.equal(japaneseSong.model, 'music2', 'vocal language must not sacrifice the scored song route')
  const precise = host.routeMusic({ play: 'song', tier: 'standard', prompt: 'lofi', lyrics: '', durationSeconds: 30, durationMode: 'exact' })
  assert.equal(precise.model, 'ace-step')
  assert.equal(precise.priceCny, 0.8)
  const instrumental = host.routeMusic({ play: 'instrumental', tier: 'standard', prompt: '轻快钢琴' })
  assert.equal(instrumental.model, 'ace-step')
  assert.equal(instrumental.priceCny, 0.8)
  const songInstrumental = host.routeMusic({ play: 'song', tier: 'standard', prompt: '轻快钢琴', instrumental: true })
  assert.equal(songInstrumental.model, 'ace-step')
  assert.equal(host.alternateMusicRequest({ play: 'instrumental', tier: 'standard', prompt: '轻快钢琴' }), undefined)
  const hiddenInstrumentalScore = host.routeMusic({ play: 'score', tier: 'standard', prompt: '重唱', instrumental: true, abc: 'X:1\nK:C\n' })
  assert.equal(hiddenInstrumentalScore.model, 'music2', 'a hidden song instrumental flag must not override score mode')
  assert.equal(host.validateMusicIntent({ play: 'cover', tier: 'standard', prompt: 'resume', coverMode: 'fast', resume: { taskId: 'remote', submittedAt: 1 } }), undefined, 'a resumed cover polls without re-carrying its input audio')
  const master = host.routeMusic({ play: 'song', tier: 'master', prompt: 'complete ballad', lyrics: '[Verse]\nhello' })
  assert.equal(master.model, 'minimax-music3')
  assert.equal(master.priceCny, 3)
  assert.equal(host.validateMusicIntent({ play: 'song', tier: 'master', prompt: 'x', lyrics: '' })?.includes('必须有歌词'), true)
  assert.equal(host.validateMusicIntent({ play: 'song', tier: 'master', prompt: 'x', lyrics: 'la', instrumental: true })?.includes('纯器乐'), true)
  assert.equal(host.validateMusicIntent({ play: 'song', tier: 'standard', prompt: 'x', lyrics: 'la', instrumental: true })?.includes('不能同时携带歌词'), true)
  assert.equal(host.validateMusicIntent({ play: 'song', tier: 'master', prompt: 'x', lyrics: 'la', bpm: 120 })?.includes('BPM'), true)
  assert.equal(host.validateMusicIntent({ play: 'song', tier: 'master', prompt: 'x', lyrics: 'la', durationSeconds: 60, durationMode: 'exact' })?.includes('精确时长'), true)
  const flash = host.routeMusic({ play: 'song', tier: 'flash', prompt: 'indie pop', lyrics: '[Verse]\nhello' })
  assert.equal(flash.model, 'ace-music-flash')
  assert.equal(flash.priceCny, 0.3)
  assert.equal(flash.precise, false)
  const flashInstrumental = host.routeMusic({ play: 'song', tier: 'flash', prompt: 'lofi piano', instrumental: true })
  assert.equal(flashInstrumental.model, 'ace-music-flash', 'flash accepts the song-mode instrumental option')
  assert.equal(host.validateMusicIntent({ play: 'song', tier: 'flash', prompt: 'x', lyrics: 'la', durationSeconds: 30, durationMode: 'exact' })?.includes('精确时长'), true)
  assert.equal(host.validateMusicIntent({ play: 'song', tier: 'flash', prompt: 'x', lyrics: 'la', bpm: 120 })?.includes('BPM'), true)
  assert.equal(host.validateMusicIntent({ play: 'song', tier: 'flash', prompt: 'x', lyrics: 'la', durationSeconds: 29 })?.includes('30'), true)
  const flashBackup = host.alternateMusicRequest({ play: 'song', tier: 'flash', prompt: 'indie pop', lyrics: '[Verse]\nhello', durationSeconds: 60, durationMode: 'flexible' })
  assert.equal(flashBackup.upstream, 'music2')
  assert.equal(flashBackup.priceCny, 0.12)
  assert.equal(flashBackup.durationSeconds, undefined, 'the cheaper fallback strips a target the scored route cannot honour')
  const original = { play: 'song', tier: 'standard', prompt: 'lofi', lyrics: '[Verse]\nla' }
  const backup = host.alternateMusicRequest(original)
  assert.equal(backup.upstream, 'ace-step')
  assert.equal(backup.priceCny, 0.8)
  const lowered = host.alternateMusicRequest({ ...original, bpm: 120, upstream: 'ace-step' })
  assert.equal(lowered.upstream, 'music2')
  assert.equal(lowered.priceCny, 0.12)
  assert.equal(lowered.bpm, undefined, 'fallback strips controls the cheaper route cannot honour')
  assert.equal(host.alternateMusicRequest({ ...original, vocalLanguage: 'ja', upstream: 'ace-step' }).vocalLanguage, 'ja', 'the scored fallback keeps the requested vocal language')
})

await check('M2 provider bodies isolate the four inverted music contracts', async () => {
  const standard = host.musicTaskBody({ play: 'song', tier: 'standard', prompt: 'indie pop', lyrics: '[Verse]\n歌词' }, host.routeMusic({ play: 'song', tier: 'standard', prompt: 'indie pop', lyrics: 'x' }))
  assert.equal(standard.model, 'music2')
  assert.equal(standard.prompt, 'indie pop')
  assert.equal(standard.metadata.lyrics, '[Verse]\n歌词')
  const japaneseStandard = host.musicTaskBody({ play: 'song', tier: 'standard', prompt: 'city pop', lyrics: '[Verse]\n夜の風', vocalLanguage: 'ja' }, host.routeMusic({ play: 'song', tier: 'standard', prompt: 'city pop', lyrics: 'x', vocalLanguage: 'ja' }))
  assert.equal(japaneseStandard.model, 'music2')
  assert.match(japaneseStandard.prompt, /^Vocal language: Japanese\. city pop$/, 'YuE2 receives the sung language in the style instead of losing its score route')
  const preciseRequest = { play: 'song', tier: 'standard', prompt: 'lofi', lyrics: '', durationSeconds: 30, durationMode: 'exact', bpm: 90, keyScale: 'C major' }
  const precise = host.musicTaskBody(preciseRequest, host.routeMusic(preciseRequest))
  assert.equal(precise.model, 'ace-step')
  assert.equal(precise.prompt, 'lofi')
  assert.equal(precise.metadata.audio_duration, 30)
  assert.equal(precise.metadata.thinking, true)
  assert.equal(precise.metadata.batch_size, 1)
  const instrumentalBody = host.musicTaskBody({ play: 'instrumental', tier: 'standard', prompt: '轻快钢琴' }, host.routeMusic({ play: 'instrumental', tier: 'standard', prompt: '轻快钢琴' }))
  assert.equal(instrumentalBody.model, 'ace-step')
  assert.equal(instrumentalBody.metadata.task_type, 't2m')
  assert.equal(instrumentalBody.metadata.is_instrumental, true)
  const coverAudio = 'data:audio/mpeg;base64,AAAA'
  const fastCoverRequest = { play: 'cover', prompt: 'brighter electro pop', referenceAudio: coverAudio, coverMode: 'fast', coverStrength: 0.65, durationSeconds: 30, durationMode: 'exact' }
  const fastCover = host.musicTaskBody(fastCoverRequest, host.routeMusic(fastCoverRequest))
  assert.equal(fastCover.model, 'ace-step')
  assert.equal(fastCover.metadata.task_type, 'cover')
  assert.equal(fastCover.metadata.reference_audio, coverAudio)
  assert.equal(fastCover.metadata.audio_cover_strength, 0.65)
  const scoredCoverRequest = { play: 'cover', prompt: 'keep melody, modern arrangement', referenceAudio: coverAudio, coverMode: 'scored', lyrics: '[Verse]\n新词' }
  const scoredCover = host.musicTaskBody(scoredCoverRequest, host.routeMusic(scoredCoverRequest))
  assert.equal(scoredCover.model, 'music2')
  assert.equal(scoredCover.metadata.task_type, 'cover')
  assert.equal(scoredCover.metadata.cot, 'melody')
  assert.equal(scoredCover.metadata.reference_audio, coverAudio)
  assert.equal(scoredCover.metadata.abc, undefined, 'YuE2 cover transcribes from the reference; sending ABC would be rejected')
  const scoreRequest = { play: 'score', prompt: 'same arrangement', lyrics: '[Verse]\n新词', abc: 'X:1\nT:Edit\nM:4/4\nL:1/4\nK:C\nC D E F|' }
  const score = host.musicTaskBody(scoreRequest, host.routeMusic(scoreRequest))
  assert.equal(score.model, 'music2')
  assert.equal(score.metadata.task_type, 't2m')
  assert.equal(score.metadata.cot, 'full')
  assert.match(score.metadata.abc, /K:C/)
  assert.equal(host.validateMusicIntent({ play: 'cover', prompt: 'x' })?.includes('参考音频'), true)
  assert.equal(host.validateMusicIntent({ play: 'score', prompt: 'x' })?.includes('ABC'), true)
  assert.equal(host.validateMusicIntent({ play: 'cover', prompt: 'x', referenceAudio: coverAudio, coverMode: 'scored', bpm: 120 })?.includes('带谱改编'), true)
  const masterRequest = { play: 'song', tier: 'master', prompt: 'cinematic pop', lyrics: '[Verse]\nhello' }
  const master = host.musicTaskBody(masterRequest, host.routeMusic(masterRequest))
  assert.equal(master.model, 'minimax-music3')
  assert.equal(master.prompt, '[Verse]\nhello', 'music3 lyrics belong in the top-level prompt')
  assert.equal(master.metadata.instructions, 'cinematic pop', 'music3 style belongs in metadata.instructions')
  const flashRequest = { play: 'song', tier: 'flash', prompt: 'indie pop', lyrics: '[Verse]\nhello', durationSeconds: 60, durationMode: 'flexible', seed: 42 }
  const flash = host.musicTaskBody(flashRequest, host.routeMusic(flashRequest))
  assert.equal(flash.model, 'ace-music-flash')
  assert.equal(flash.prompt, '[Verse]\nhello', 'flash receives lyrics in the prompt, like music3')
  assert.equal(flash.metadata.instructions, 'indie pop', 'flash style caption belongs in metadata.instructions')
  assert.equal(flash.metadata.task_type, 't2m')
  assert.equal(flash.metadata.audio_duration, 60)
  assert.equal(flash.metadata.seed, 42)
  assert.equal(flash.metadata.is_instrumental, undefined)
  const flashInstrumentalRequest = { play: 'song', tier: 'flash', prompt: 'lofi piano', instrumental: true }
  const flashInstrumental = host.musicTaskBody(flashInstrumentalRequest, host.routeMusic(flashInstrumentalRequest))
  assert.equal(flashInstrumental.model, 'ace-music-flash')
  assert.equal(flashInstrumental.prompt, '[Instrumental]', 'the gateway requires a non-empty prompt even for instrumental')
  assert.equal(flashInstrumental.metadata.is_instrumental, true)
})

await check('M3 the engine submits, polls, downloads and preserves score metadata', async () => {
  const upstream = await startUpstream()
  try {
    const result = await host.generateMusic(
      { apiUrl: upstream.base, apiKey: 'sk-music', channelName: 'MusicSmoke' },
      { play: 'song', tier: 'standard', prompt: '温柔中文流行', lyrics: '[Verse]\n晚风吹过街口' },
      new AbortController().signal,
    )
    assert.equal(result.audios.length, 1)
    assert.deepEqual(result.audios[0].bytes, MP3)
    assert.equal(result.audios[0].mime, 'audio/mpeg')
    assert.match(result.scoreAbc ?? '', /T:Smoke/)
    assert.equal(result.durationSeconds, 30)
    assert.equal(upstream.state.submits.length, 1)
    assert.equal(upstream.state.submits[0].model, 'music2')
    assert.equal(upstream.state.submits[0].metadata.task_type, 't2m')
    assert.equal(upstream.state.polls.length, 1)
    assert.equal(upstream.state.downloads.length, 1)
  } finally {
    await upstream.close()
  }
})

await check('M3b ace-music-flash submits its caption/lyrics contract and reads a WAV result length', async () => {
  const wav = pcmWav(1.5)
  let submitted
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'POST' && url.pathname === '/v1/videos') {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        submitted = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'flash-wav-1', status: 'queued' }))
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/v1/videos/flash-wav-1') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'flash-wav-1', status: 'completed',
        metadata: { url: `http://127.0.0.1:${server.address().port}/flash.wav` },
      }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/flash.wav') {
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(wav.length) })
      res.end(wav)
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const request = { play: 'song', tier: 'flash', prompt: 'indie pop', lyrics: '[Verse]\nhello', durationSeconds: 60, durationMode: 'flexible', seed: 7 }
    const result = await host.generateMusic(
      { apiUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'sk-music', channelName: 'FlashSmoke' },
      request,
      new AbortController().signal,
    )
    assert.equal(submitted.model, 'ace-music-flash')
    assert.equal(submitted.prompt, '[Verse]\nhello')
    assert.equal(submitted.metadata.instructions, 'indie pop')
    assert.equal(submitted.metadata.audio_duration, 60)
    assert.equal(submitted.metadata.seed, 7)
    assert.equal(result.audios[0].mime, 'audio/wav')
    assert.ok(Math.abs((result.audios[0].duration ?? 0) - 1.5) < 0.01, 'the WAV header supplies the real length when the gateway returns no duration')
    assert.ok(Math.abs((result.durationSeconds ?? 0) - 1.5) < 0.01)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

await check('M4 the runtime persists audio and history with route/price provenance', async () => {
  const upstream = await startUpstream()
  try {
    const runtime = new host.ImageGenerationRuntime(() => ({
      channels: [{ id: 'default', preset: '', name: 'MusicChannel', apiUrl: upstream.base, apiKey: 'sk-test', apiUrlFull: false, models: [], videoModels: [] }],
      defaultChannelId: 'default',
    }))
    const result = await runtime.runMusic({ play: 'song', tier: 'standard', prompt: '温柔中文流行', lyrics: '[Verse]\n晚风吹过街口' })
    assert.equal(result.audios.length, 1)
    assert.match(result.audios[0].url, /\/api\/dsh-imagegen\/music\/file\//)
    assert.equal(result.model, 'music2')
    assert.equal(result.priceCny, 0.12)
    const entries = await host.listMusicHistory()
    assert.equal(entries.length, 1)
    assert.equal(entries[0].model, 'music2')
    assert.equal(entries[0].priceCny, 0.12)
    assert.match(entries[0].scoreAbc ?? '', /T:Smoke/)
    const file = entries[0].audios[0].url.split('/').pop()
    const read = await host.readMusicFile(file)
    assert.equal(read.mime, 'audio/mpeg')
    assert.equal(read.size, MP3.length)
  } finally {
    await upstream.close()
  }
})

await check('M5 a pending row restores as a resume request instead of paying twice', async () => {
  const pending = {
    localTaskId: 'local-restore-1',
    remoteTaskId: 'remote-1',
    submittedAt: Date.now(),
    channelName: 'MusicChannel',
    upstream: 'music2',
    request: { play: 'song', tier: 'standard', prompt: 'restore me', lyrics: '[Verse]\nback' },
  }
  await host.writePendingMusicTask(pending)
  let seen
  let reads = 0
  const queue = new host.MusicTaskQueue(async request => {
    seen = request
    return { audios: [], model: 'music2', priceCny: 0.12 }
  }, 1, {
    readPending: async () => { reads += 1; return { tasks: [pending] } },
    writePending: async () => {},
    removePending: async () => {},
    recordFailure: () => {},
  })
  const outcome = await queue.restorePending()
  assert.equal(outcome.restored, 1)
  const again = await queue.restorePending()
  assert.equal(again.restored, 1)
  assert.equal(reads, 1, 'task-list polling must not reread the pending index every few seconds')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(seen.resume.taskId, 'remote-1', 'the restored task reattaches rather than submitting anew')
  assert.equal(seen.upstream, 'music2')
  queue.dispose()
  await host.removePendingMusicTask(pending.localTaskId)
})

await check('M5b host-written lyrics are cleaned without deleting fenced content', async () => {
  const prompts = []
  const runtime = new host.ImageGenerationRuntime(() => ({ channels: [], defaultChannelId: '' }), undefined, undefined, {
    available: () => true,
    label: () => 'chat-smoke',
    complete: async request => {
      prompts.push(request)
      return '<think>hidden reasoning</think>```text\n[Verse]\n晚风吹过街口\n[Chorus]\n把今天唱完\n```'
    },
  })
  const lyrics = await runtime.writeMusicLyrics({ topic: '下班路上的晚霞', language: '中文' })
  assert.equal(lyrics, '[Verse]\n晚风吹过街口\n[Chorus]\n把今天唱完')
  await runtime.writeMusicLyrics({ topic: '演唱一首日文歌曲' })
  assert.equal(prompts.length, 2)
  assert.match(prompts[0].system, /多语言歌词创作助手/)
  assert.match(prompts[1].content, /自动判断；主题明确要求某种语言时必须使用该语言/)
  assert.doesNotMatch(prompts[1].content, /语言：中文/, 'an automatic lyric request must not force Chinese')
})

await check('M5c retry only uses the backup plan when explicitly requested', async () => {
  const attempts = []
  const queue = new host.MusicTaskQueue(async request => {
    attempts.push(request)
    if (attempts.length === 1) throw new Error('upstream failed')
    return { audios: [], model: request.upstream ?? 'music2', priceCny: request.priceCny ?? 0.12 }
  }, 1, {
    readPending: async () => ({ tasks: [] }),
    writePending: async () => {},
    removePending: async () => {},
    recordFailure: () => {},
  })
  const first = queue.submit({ play: 'song', tier: 'standard', prompt: 'lofi', lyrics: '[Verse]\nla' })
  await new Promise(resolve => setTimeout(resolve, 30))
  const retried = queue.retry(first.id, true)
  assert.notEqual(retried, undefined)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0].upstream, undefined, 'the first attempt uses ordinary intent routing')
  assert.equal(attempts[1].upstream, 'ace-step', 'the explicit backup is not re-routed back to the failed engine')
  queue.dispose()
})

await check('M5d retry after an upstream terminal failure pays for a fresh render instead of polling it', async () => {
  const upstream = await startUpstream()
  upstream.state.terminalFailure = true
  try {
    const channel = { apiUrl: upstream.base, apiKey: 'sk-music', channelName: 'MusicSmoke' }
    const queue = new host.MusicTaskQueue(request => host.generateMusic(channel, request, new AbortController().signal), 1, {
      readPending: async () => ({ tasks: [] }),
      writePending: async () => {},
      removePending: async () => {},
      recordFailure: () => {},
    })
    const first = queue.submit({ play: 'song', tier: 'standard', prompt: 'lofi', lyrics: '[Verse]\nla' })
    await new Promise(resolve => setTimeout(resolve, 60))
    const retried = queue.retry(first.id, false)
    assert.notEqual(retried, undefined)
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(upstream.state.submits.length, 2, 'terminal upstream failure cannot be recovered by polling, so retry must submit a fresh render')
    assert.equal(upstream.state.polls.length, 2)
    queue.dispose()
  } finally {
    await upstream.close()
  }
})

await check('M6 the music file route answers byte ranges so audio can seek', async () => {
  const filePath = join(dataRoot, 'range-test.mp3')
  writeFileSync(filePath, MP3)
  const routes = host.makeRoutes({
    settings: { describe: () => [], mutate: async () => {}, writable: true },
    music: {
      list: async () => [],
      remove: async () => undefined,
      clear: async () => [],
      readFile: async file => file === 'range-test.mp3' ? { path: filePath, size: MP3.length, mime: 'audio/mpeg' } : undefined,
    },
  })
  const route = routes.find(row => row.kind === 'prefix' && row.path === '/api/dsh-imagegen/music/file')
  assert.notEqual(route, undefined)
  const server = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = `http://127.0.0.1:${server.address().port}/api/dsh-imagegen/music/file/range-test.mp3`
    const full = await fetch(address)
    assert.equal(full.status, 200)
    assert.equal(full.headers.get('accept-ranges'), 'bytes')
    assert.equal(Buffer.from(await full.arrayBuffer()).length, MP3.length)
    const partial = await fetch(address, { headers: { range: 'bytes=0-9' } })
    assert.equal(partial.status, 206)
    assert.equal(partial.headers.get('content-range'), `bytes 0-9/${MP3.length}`)
    assert.equal(Buffer.from(await partial.arrayBuffer()).length, 10)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

await check('M7 the music UI hides models and exposes the agreed creation flow', async () => {
  const panel = readFileSync(new URL('../src/client/MusicPanel.tsx', import.meta.url), 'utf8')
  const shell = readFileSync(new URL('../src/client/ImageGenPanel.tsx', import.meta.url), 'utf8')
  const locales = readFileSync(new URL('../src/client/locales.ts', import.meta.url), 'utf8')
  // Both entry points for a video score, and the fact that they are the SAME
  // action: the toolbar button and the menu item must not grow two code paths.
  const nodeBody = readFileSync(new URL('../src/client/canvas/node-body.tsx', import.meta.url), 'utf8')
  const menu = readFileSync(new URL('../src/client/canvas/context-menu.tsx', import.meta.url), 'utf8')
  assert.equal(nodeBody.includes('A.requestVideoBgm(node)'), true, 'the clip hover toolbar starts a score')
  assert.equal(menu.includes('A.requestVideoBgm(node)'), true, 'the clip context menu starts the same score')
  assert.equal(nodeBody.includes("tt('canvas.videoBgm')"), true)
  assert.equal(menu.includes("tt('canvas.videoBgm')"), true)
  assert.equal(panel.includes('VOCAL_LANGUAGES'), true, 'the only dropdown is the vocal-language control')
  assert.equal(panel.includes('setVocalLanguage(normalizeVocalLanguage(request.vocalLanguage'), true, 'restored legacy language names are normalized into select values')
  assert.equal((panel.match(/<select/g) ?? []).length, 1, 'no model dropdown may join the vocal-language select')
  assert.equal(panel.includes('LYRIC_SEGMENTS'), true)
  assert.equal(panel.includes('music.submit'), true)
  assert.equal(panel.includes('formatPriceCny'), false, 'the workbench never formats a price')
  assert.equal(panel.includes('music.confirm.master'), false, 'no price confirm gate may remain')
  assert.equal(panel.includes('window.confirm'), true, 'the alternate-route warning confirm stays')
  assert.equal(panel.includes('¥'), false, 'no hard-coded currency glyphs in the panel')
  assert.equal(panel.includes('tierPrice'), false, 'tier cards render no price span')
  assert.equal(panel.includes('priceCny: selected.priceCny'), false, 'the details drawer does not render priceCny')
  for (const tag of ['Intro', 'Verse', 'Chorus', 'Bridge', 'Outro']) assert.equal(panel.includes(`'${tag}'`), true)
  const order = ['music.mode.song', 'music.mode.instrumental', 'music.mode.cover', 'music.mode.score'].map(key => panel.indexOf(key))
  assert.deepEqual(order.map(index => index >= 0), [true, true, true, true])
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'modes stay in creation-flow order: song → instrumental → cover → score')
  assert.equal(shell.includes('<MusicPanel'), true)
  assert.equal(locales.includes("'workspace.music'"), true)
  const visibleMusicCopy = [...locales.matchAll(/'music\.[^']+':\s*'([^']*)'/g)].map(match => match[1]).join('\n')
  assert.equal(/music2|ace-step|minimax-music3/i.test(visibleMusicCopy), false, 'user-facing copy never names the hidden engines')
  assert.equal(/¥|价格|免费|付费|预算|计费|\{price\}|\bprice\b|\bcost\b|\bfree\b|inexpensive|бесплатн|платн|тариф|бюджет/i.test(visibleMusicCopy), false, 'user-facing music copy never mentions prices or cost')
  assert.equal(locales.includes('music.confirm.master'), false, 'the master price confirm key is gone')
  assert.equal(locales.includes('music.price.estimated'), false, 'the price estimate key is gone')
  assert.equal(locales.includes('music.route.'), false, 'unused route copy keys are gone')
})

await check('M8 one history entry copies its audio into the canvas asset library', async () => {
  const filePath = join(dataRoot, 'entry-a-0.mp3')
  writeFileSync(filePath, MP3)
  const entry = {
    id: 'entry-a',
    createdAt: Date.now(),
    title: '晚风',
    play: 'song',
    prompt: '温柔中文流行',
    audios: [{ url: '/api/dsh-imagegen/music/file/entry-a-0.mp3', mime: 'audio/mpeg', bytes: MP3.length }],
  }
  const musicWith = audios => ({
    list: async () => [{ ...entry, audios }],
    remove: async () => undefined,
    clear: async () => [],
    readFile: async file => file === 'entry-a-0.mp3' ? { path: filePath, size: MP3.length, mime: 'audio/mpeg' } : undefined,
  })
  const calls = []
  const canvas = {
    putFile: async input => {
      calls.push(input)
      return {
        assetId: 'asset-1',
        url: '/api/dsh-imagegen/canvas/asset/asset-1',
        mime: input.mime,
        bytes: input.data.byteLength,
        width: 0,
        height: 0,
        kind: 'file',
        name: input.name,
        origin: input.origin,
        originId: input.originId,
      }
    },
  }
  const post = async (deps, payload) => {
    const routes = host.makeRoutes({
      settings: { describe: () => [], mutate: async () => {}, writable: true },
      music: deps.music ?? musicWith(entry.audios),
      ...deps.canvas === undefined ? {} : { canvas: deps.canvas },
    })
    const route = routes.find(row => row.kind === 'exact' && row.path === '/api/dsh-imagegen/music/canvas-import')
    assert.notEqual(route, undefined, 'the canvas-import route exists')
    const server = createServer((req, res) => { void route.handler(req, res) })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/dsh-imagegen/music/canvas-import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      return await response.json()
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  }

  const ok = await post({ canvas }, { entryId: 'entry-a' })
  assert.equal(ok.ok, true, 'a known entry imports')
  assert.equal(calls.length, 1, 'exactly one file reaches the canvas store')
  assert.equal(calls[0].mime, 'audio/mpeg', 'the MIME comes from the bytes on disk, not the request')
  assert.equal(calls[0].origin, 'generated')
  assert.equal(calls[0].originId, 'entry-a')
  assert.equal(calls[0].name, '晚风.mp3', 'the asset keeps a real audio suffix')
  assert.equal(Buffer.from(calls[0].data).length, MP3.length)
  assert.equal(ok.asset.kind, 'file')
  assert.equal(ok.asset.name, '晚风.mp3')

  const unsupported = await post({ canvas: {} }, { entryId: 'entry-a' })
  assert.equal(unsupported.code, 'canvas-files-unsupported', 'a backend without file assets refuses by name')
  assert.equal(calls.length, 1, 'nothing is copied when the backend cannot store it')

  const missingEntry = await post({ canvas }, { entryId: 'nope' })
  assert.equal(missingEntry.code, 'music-not-found')

  const noAudio = await post({ canvas, music: musicWith([]) }, { entryId: 'entry-a' })
  assert.equal(noAudio.code, 'music-audio-missing', 'an entry without audio is reported, not crashed on')

  const goneFile = await post({
    canvas,
    music: { ...musicWith(entry.audios), readFile: async () => undefined },
  }, { entryId: 'entry-a' })
  assert.equal(goneFile.code, 'music-audio-missing', 'a pruned file is reported as missing audio')
})

await check('M9 derived takes remember their parent, root and generation', async () => {
  // M4 leaves a real entry behind; the chain assertions count rows, so start clean.
  await host.clearMusicHistory()
  const write = async (prompt, extra = {}) => (await host.appendMusicHistory(
    { play: 'score', prompt, abc: 'X:1\nK:C\nC D E', ...extra },
    [{ bytes: MP3, mime: 'audio/mpeg' }],
  ))[0]

  const a = await write('第一版')
  assert.equal(a.parentId, undefined, 'an original take has no parent')
  assert.equal(a.generation, undefined, 'generation is omitted, not written as 1')

  const b = await write('第二版', { sourceEntryId: a.id })
  assert.equal(b.parentId, a.id)
  assert.equal(b.rootId, a.id)
  assert.equal(b.generation, 2)

  const c = await write('第三版', { sourceEntryId: b.id })
  assert.equal(c.parentId, b.id)
  assert.equal(c.rootId, a.id, 'the root stays the first take, not the immediate parent')
  assert.equal(c.generation, 3)

  // A sibling: the second 改谱 from the same parent. Allowed on purpose.
  const sibling = await write('第二版·另一条', { sourceEntryId: a.id })
  assert.equal(sibling.generation, 2)
  assert.equal(sibling.rootId, a.id)

  const manual = await write('手工粘贴的谱')
  assert.equal(manual.parentId, undefined, 'pasting a score invents no source')

  const orphan = await write('来源已被淘汰', { sourceEntryId: 'entry-that-is-gone' })
  assert.equal(orphan.parentId, undefined, 'an evicted source means "no source", not an error')
  assert.equal(orphan.audios.length, 1, 'the paid audio still lands in history')

  const listed = await host.listMusicHistory()
  assert.equal(listed.length, 6)
  assert.equal(listed[0].id, orphan.id, 'the newest take is first')

  await host.clearMusicHistory()
})

await check('M10 the pending mirror and the restart path both keep sourceEntryId', async () => {
  const source = (await host.appendMusicHistory(
    { play: 'song', prompt: '母本', lyrics: 'la' },
    [{ bytes: MP3, mime: 'audio/mpeg' }],
  ))[0]

  const upstream = await startUpstream()
  try {
    const runtime = new host.ImageGenerationRuntime(() => ({
      channels: [{ id: 'default', preset: '', name: 'MusicChannel', apiUrl: upstream.base, apiKey: 'sk-test', apiUrlFull: false, models: [], videoModels: [] }],
      defaultChannelId: 'default',
    }))
    const written = []
    const queue = new host.MusicTaskQueue((request, signal) => runtime.runMusic(request, signal), 1, {
      readPending: async () => ({ tasks: [] }),
      writePending: async entry => { written.push(entry) },
      removePending: async () => {},
      recordFailure: () => {},
    })
    queue.submit({ play: 'score', prompt: '从母本改谱', abc: 'X:1\nK:C\nC D E', sourceEntryId: source.id })
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(written.length, 1, 'the in-flight render writes one pending row')
    assert.equal(written[0].request.sourceEntryId, source.id, 'the chain survives a host restart')
    queue.dispose()

    // A video score's target must survive the same round trip: otherwise a task
    // that finishes after a restart has no clip to mix onto, and the ¥0.8 spent
    // on it can only be re-spent.
    const scored = []
    const scoredQueue = new host.MusicTaskQueue((request, signal) => runtime.runMusic(request, signal), 1, {
      readPending: async () => ({ tasks: [] }),
      writePending: async entry => { scored.push(entry) },
      removePending: async () => {},
      recordFailure: () => {},
    })
    scoredQueue.submit({
      play: 'video-bgm',
      prompt: '温暖的弦乐',
      durationSeconds: 10,
      durationMode: 'exact',
      targetVideo: { url: '/api/dsh-imagegen/video/file/clip-0.mp4', mime: 'video/mp4', durationSeconds: 10, title: '镜头一', canvasId: 'canvas-1' },
    })
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(scored.length, 1, 'the in-flight video score wrote one pending row')
    assert.equal(scored[0].request.targetVideo.canvasId, 'canvas-1', 'the clip travels with the pending row')
    scoredQueue.dispose()

    let restoredScore
    const scoredRestore = new host.MusicTaskQueue(async request => {
      restoredScore = request
      return { audios: [] }
    }, 1, {
      readPending: async () => ({ tasks: scored }),
      writePending: async () => {},
      removePending: async () => {},
      recordFailure: () => {},
    })
    await scoredRestore.restorePending()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(restoredScore.targetVideo.durationSeconds, 10, 'the resumed score still knows its clip')
    assert.equal(restoredScore.targetVideo.title, '镜头一')
    scoredRestore.dispose()

    // And the restart path rebuilds the same request, so the finished row still
    // chains even though the browser that submitted it is long gone.
    let seen
    const restored = new host.MusicTaskQueue(async request => {
      seen = request
      return { audios: [] }
    }, 1, {
      readPending: async () => ({ tasks: written }),
      writePending: async () => {},
      removePending: async () => {},
      recordFailure: () => {},
    })
    await restored.restorePending()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(seen.sourceEntryId, source.id, 'the resumed request still names its source')
    restored.dispose()
  } finally {
    await upstream.close()
    await host.clearMusicHistory()
  }
})

/** The two route paths these checks post to (the host exports no path constants). */
const MUSIC_SUBMIT = '/api/dsh-imagegen/music/tasks/submit'
const MUSIC_RETRY = '/api/dsh-imagegen/music/tasks/retry'

/** POST one body to one exact route and return its JSON envelope. */
async function postRoute(routes, path, payload) {
  const route = routes.find(row => row.kind === 'exact' && row.path === path)
  assert.notEqual(route, undefined, `route ${path} exists`)
  const server = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    return await response.json()
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

await check('M11 a video score is measured before it is queued, and refuses for free', async () => {
  const upstream = await startUpstream()
  let runtime
  try {
    const channelView = {
      channels: [{ id: 'default', preset: '', name: 'MusicChannel', apiUrl: upstream.base, apiKey: 'sk-test', apiUrlFull: false, models: [], videoModels: [] }],
      defaultChannelId: 'default',
    }
    runtime = new host.ImageGenerationRuntime(() => channelView)
    const probeWith = (probe, available = true) => ({
      available: () => available,
      describe: () => 'fake ffprobe',
      probe: async url => {
        if (url.includes('missing')) throw new host.ClipBgmError('video-unresolvable', '这条视频的本地文件已不在')
        return { path: '/tmp/fake.mp4', probe }
      },
    })
    const video = { url: '/api/dsh-imagegen/video/file/clip-0.mp4', mime: 'video/mp4', title: '镜头一', nodeId: 'node-1', canvasId: 'canvas-1' }
    const routesFor = probe => host.makeRoutes({
      settings: { describe: () => [], mutate: async () => {}, writable: true },
      // The submit route gates on the CHANNEL VIEW, not on the runtime's own.
      resolveChannels: () => channelView,
      runtime,
      bgm: probeWith(probe),
    })
    const h264 = { durationSeconds: 3.2, hasAudio: false, width: 1080, height: 1920, displayWidth: 1080, displayHeight: 1920, codecName: 'h264', formatName: 'mov,mp4,m4a,3gp,3g2,mj2' }

    const ok = await postRoute(routesFor(h264), MUSIC_SUBMIT, { play: 'video-bgm', prompt: '温暖的弦乐', targetVideo: video })
    assert.equal(ok.ok, true, JSON.stringify(ok))
    assert.equal(ok.task.request.play, 'video-bgm', 'the parser must not rewrite video-bgm into a song')
    assert.equal(ok.task.request.priceCny, 0.8, 'one precise ACE-Step render')
    assert.equal(ok.task.request.durationSeconds, 5, 'a 3.2s clip is scored at the 5s floor')
    assert.equal(ok.task.request.durationMode, 'exact')
    assert.equal(ok.task.request.targetVideo.durationSeconds, 3.2, 'the target keeps the MEASURED length')
    assert.equal(ok.task.request.targetVideo.canvasId, 'canvas-1', 'the canvas lineage survives parsing')

    await new Promise(resolve => setTimeout(resolve, 300))
    const body = upstream.state.submits.at(-1)
    assert.equal(body.metadata.task_type, 't2m', 'video scores are t2m, never cover')
    assert.equal(body.metadata.audio_duration, 5)
    assert.equal('lyrics' in body.metadata, false, 'no lyrics reach the engine')
    assert.equal('reference_audio' in body.metadata, false, 'the clip is never uploaded')

    const entries = await host.listMusicHistory()
    assert.equal(entries[0].targetVideo.canvasId, 'canvas-1', 'the history row remembers the clip')
    assert.equal(entries[0].targetVideo.durationSeconds, 3.2)

    const tooLong = await postRoute(routesFor({ ...h264, durationSeconds: 301.4 }), MUSIC_SUBMIT, { play: 'video-bgm', prompt: 'x', targetVideo: video })
    assert.equal(tooLong.code, 'video-too-long')
    assert.equal(tooLong.ok, false)

    const vp9 = await postRoute(routesFor({ ...h264, codecName: 'vp9', formatName: 'matroska,webm' }), MUSIC_SUBMIT, { play: 'video-bgm', prompt: 'x', targetVideo: video })
    assert.equal(vp9.code, 'bgm-unsupported-video', 'a webm clip is refused rather than silently re-encoded')

    const gone = await postRoute(routesFor(h264), MUSIC_SUBMIT, { play: 'video-bgm', prompt: 'x', targetVideo: { ...video, url: '/api/dsh-imagegen/video/file/missing-0.mp4' } })
    assert.equal(gone.code, 'video-unresolvable')

    const noTools = await postRoute(host.makeRoutes({
      settings: { describe: () => [], mutate: async () => {}, writable: true },
      resolveChannels: () => channelView,
      runtime,
      bgm: { available: () => false, describe: () => 'ffmpeg: not found', probe: async () => { throw new host.ClipBgmError('bgm-tools-missing', '需要 ffprobe 才能检查视频') } },
    }), MUSIC_SUBMIT, { play: 'video-bgm', prompt: 'x', targetVideo: video })
    assert.equal(noTools.code, 'bgm-tools-missing', 'a host without ffmpeg refuses before charging')

    // ffprobe present, ffmpeg absent: `probe()` would happily answer, so only a
    // complete-capability gate can refuse this BEFORE the charge. Without it the
    // user pays, the score renders, and the mix fails later.
    const ffprobeOnly = await postRoute(host.makeRoutes({
      settings: { describe: () => [], mutate: async () => {}, writable: true },
      resolveChannels: () => channelView,
      runtime,
      bgm: probeWith(h264, false),
    }), MUSIC_SUBMIT, { play: 'video-bgm', prompt: 'x', targetVideo: video })
    assert.equal(ffprobeOnly.code, 'bgm-tools-missing', 'ffprobe alone is not enough: mixing needs ffmpeg too')

    const noTarget = await postRoute(routesFor(h264), MUSIC_SUBMIT, { play: 'video-bgm', prompt: 'x' })
    assert.equal(noTarget.code, 'invalid-request')

    const withLyrics = await postRoute(routesFor(h264), MUSIC_SUBMIT, { play: 'video-bgm', prompt: 'x', lyrics: '唱点什么', targetVideo: video })
    assert.equal(withLyrics.code, 'invalid-request', 'lyrics are refused instead of silently ignored')

    const submitsAfterRefusals = upstream.state.submits.length
    assert.equal(submitsAfterRefusals, 1, 'nothing was queued or charged by the refusals')

    // A retry is a second charge, so it re-runs the same free preflight.
    const retry = await postRoute(routesFor({ ...h264, codecName: 'vp9', formatName: 'matroska,webm' }), MUSIC_RETRY, { id: ok.task.id })
    assert.equal(retry.code, 'bgm-unsupported-video', 'retry refuses a clip that is no longer mixable')
    assert.equal(upstream.state.submits.length, 1, 'the refused retry never reached the engine')

    // A retry re-measures instead of reusing the stale target: the clip may have
    // been re-cut since the first attempt.
    const remeasured = await postRoute(routesFor({ ...h264, durationSeconds: 8.4 }), MUSIC_RETRY, { id: ok.task.id })
    assert.equal(remeasured.ok, true, JSON.stringify(remeasured))
    assert.equal(remeasured.task.request.play, 'video-bgm')
    assert.equal(remeasured.task.request.durationSeconds, 9, 'retry scores the re-measured length (8.4s -> 9s)')
    assert.equal(remeasured.task.request.targetVideo.durationSeconds, 8.4, 'and records what the file really is')
  } finally {
    // The submitted scores are still polling when the assertions end; leaving
    // them running keeps the engine's poll timers — and this process — alive
    // for the full upstream timeout.
    runtime?.musicQueue.dispose()
    await upstream.close()
    await host.clearMusicHistory()
  }
})

await check('M11b the real submit route accepts the fast-song tier and attaches its price', async () => {
  let captured
  const runtime = {
    musicQueue: {
      submit: (request) => {
        captured = request
        return { id: 'flash-route-task', request, status: 'queued', createdAt: 1 }
      },
    },
  }
  const routes = host.makeRoutes({
    settings: { describe: () => [], mutate: async () => {}, writable: true },
    resolveChannels: () => ({ channels: [{ id: 'default', preset: '', name: 'MusicChannel', apiUrl: 'https://example.test/v1', apiKey: 'sk-test', apiUrlFull: false, models: [], videoModels: [] }], defaultChannelId: 'default' }),
    runtime,
  })
  const result = await postRoute(routes, MUSIC_SUBMIT, { play: 'song', tier: 'flash', prompt: 'indie pop', lyrics: '[Verse]\nhello' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(captured.tier, 'flash', 'the route must preserve the flash tier instead of folding it into standard')
  assert.equal(captured.priceCny, 0.3)
  assert.equal(captured.play, 'song')
})

await check('M12 a 200 that is really a web page is refused, not stored as music', async () => {
  // A gateway answered with HTML (wrong base URL, or a login page): the download
  // is "successful" and the bytes are not audio. Storing them would spend the
  // money and leave the user with a player that plays silence.
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'POST' && url.pathname === '/v1/videos') {
      req.resume()
      req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'html-task', status: 'queued' })) })
      return
    }
    if (url.pathname === '/v1/videos/html-task') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'html-task', status: 'succeeded', metadata: { url: `http://127.0.0.1:${server.address().port}/portal`, duration: 30 } }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><body>请先登录</body></html>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const runtime = new host.ImageGenerationRuntime(() => ({
      channels: [{ id: 'default', preset: '', name: 'MusicChannel', apiUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'sk-test', apiUrlFull: false, models: [], videoModels: [] }],
      defaultChannelId: 'default',
    }))
    await host.clearMusicHistory()
    const failure = await runtime.runMusic({ play: 'song', tier: 'standard', prompt: '被网页顶替的音频', lyrics: '[Verse]\nla' })
      .then(() => undefined, error => error)
    assert.notEqual(failure, undefined, 'an HTML body is a failure, not a track')
    assert.equal(failure.code, 'not-audio', `expected not-audio, got ${failure?.code}: ${failure?.message}`)
    assert.match(failure.message, /不是音频文件/)
    assert.equal((await host.listMusicHistory()).length, 0, 'nothing is persisted for a non-audio body')
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})


rmSync(dataRoot, { recursive: true, force: true })

for (const row of results) console.log(row)
if (results.some(row => row.startsWith('FAIL'))) process.exit(1)
console.log(`music smoke: ${results.length} checks passed`)
