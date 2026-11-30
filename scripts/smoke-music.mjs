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
  const original = { play: 'song', tier: 'standard', prompt: 'lofi', lyrics: '[Verse]\nla' }
  const backup = host.alternateMusicRequest(original)
  assert.equal(backup.upstream, 'ace-step')
  assert.equal(backup.priceCny, 0.8)
  const lowered = host.alternateMusicRequest({ ...original, bpm: 120, upstream: 'ace-step' })
  assert.equal(lowered.upstream, 'music2')
  assert.equal(lowered.priceCny, 0.12)
  assert.equal(lowered.bpm, undefined, 'fallback strips controls the cheaper route cannot honour')
})

await check('M2 provider bodies isolate the three inverted music contracts', async () => {
  const standard = host.musicTaskBody({ play: 'song', tier: 'standard', prompt: 'indie pop', lyrics: '[Verse]\n歌词' }, host.routeMusic({ play: 'song', tier: 'standard', prompt: 'indie pop', lyrics: 'x' }))
  assert.equal(standard.model, 'music2')
  assert.equal(standard.prompt, 'indie pop')
  assert.equal(standard.metadata.lyrics, '[Verse]\n歌词')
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
  const runtime = new host.ImageGenerationRuntime(() => ({ channels: [], defaultChannelId: '' }), undefined, undefined, {
    available: () => true,
    label: () => 'chat-smoke',
    complete: async () => '<think>hidden reasoning</think>```text\n[Verse]\n晚风吹过街口\n[Chorus]\n把今天唱完\n```',
  })
  const lyrics = await runtime.writeMusicLyrics({ topic: '下班路上的晚霞', language: '中文' })
  assert.equal(lyrics, '[Verse]\n晚风吹过街口\n[Chorus]\n把今天唱完')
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
  assert.equal(panel.includes('<select'), false, 'the workbench must not grow a model dropdown')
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

rmSync(dataRoot, { recursive: true, force: true })

for (const row of results) console.log(row)
if (results.some(row => row.startsWith('FAIL'))) process.exit(1)
console.log(`music smoke: ${results.length} checks passed`)
