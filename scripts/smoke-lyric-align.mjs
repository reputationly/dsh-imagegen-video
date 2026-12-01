/**
 * Offline smoke suite for ASR lyric alignment: exact matches, interpolated
 * gaps, repeated sections consumed in order, low-match refusal and monotonic
 * starts, plus the host route shape against a fake speech service.
 */
import assert from 'node:assert/strict'
import { alignLyrics } from '../src/music-lyric-align.ts'

const results = []
function check(name, fn) {
  try { fn(); results.push(['PASS', name]) } catch (error) { results.push(['FAIL', name, error.message]) }
}

/** Build heard tokens: text at constant pace from a start time. */
function heard(lines, { startAt = 0, perChar = 0.2, gap = 1 } = {}) {
  const tokens = []
  let t = startAt
  for (const line of lines) {
    for (const c of [...line]) { tokens.push({ t, token: c }); t += perChar }
    t += gap
  }
  return [{ tokens }]
}

const LYRICS = '[Verse]\n今天下午三点钟\n阳光洒在窗台上\n[Chorus]\n慢慢走别着急\n时间还很多呢'

// exact: every character heard in order, every line anchored
{
  const lines = ['今天下午三点钟', '阳光洒在窗台上', '慢慢走别着急', '时间还很多呢']
  const alignment = alignLyrics(LYRICS, heard(lines))
  check('exact match anchors every line', () => {
    assert.equal(alignment.lines.length, 4)
    assert.ok(alignment.matchedRatio > 0.9)
    for (const line of alignment.lines) assert.equal(line.matched, true, `line ${line.index} anchored`)
    assert.ok(alignment.lines[0].start < alignment.lines[1].start)
  })
}

// missing line: line 2 unheard, interpolated between 1 and 3
{
  const lines = ['今天下午三点钟', '慢慢走别着急', '时间还很多呢']
  const alignment = alignLyrics(LYRICS, heard(lines, { perChar: 0.2, gap: 1 }))
  check('unheard line interpolated between anchors', () => {
    assert.equal(alignment.lines.length, 4)
    assert.equal(alignment.lines[1].matched, false)
    assert.ok(alignment.lines[1].start >= alignment.lines[0].start, 'after previous anchor')
    assert.ok(alignment.lines[1].start <= alignment.lines[2].start, 'before next anchor')
  })
}

// repeated chorus: the same text twice must consume heard chars in order
{
  const repeated = '[Verse]\n独一无二的词\n[Chorus]\n重复副歌部分\n[Chorus]\n重复副歌部分'
  const lines = ['独一无二的词', '重复副歌部分', '重复副歌部分']
  const alignment = alignLyrics(repeated, heard(lines, { perChar: 0.15, gap: 2 }))
  check('repeated chorus consumed in order', () => {
    assert.equal(alignment.lines.length, 3)
    assert.ok(alignment.lines[1].matched && alignment.lines[2].matched)
    assert.ok(alignment.lines[1].start < alignment.lines[2].start, 'second chorus after the first')
    assert.ok(alignment.lines[2].start - alignment.lines[1].start > 0.5, 'not stacked on the same moment')
  })
}

// garbage recognition: nothing usable
{
  const noise = heard(['xyz abc def ghi'], { perChar: 0.1 })
  const alignment = alignLyrics(LYRICS, noise)
  check('low match declared unavailable', () => {
    assert.equal(alignment.lines.length, 0)
    assert.ok(alignment.matchedRatio < 0.4)
  })
}

// monotonic even when interpolation disagrees
{
  const lines = ['今天下午三点钟', '阳光洒在窗台上', '时间还很多呢']
  const alignment = alignLyrics(LYRICS, heard(lines, { perChar: 0.2, gap: 0.5 }))
  check('starts never decrease', () => {
    for (let i = 1; i < alignment.lines.length; i++) {
      assert.ok(alignment.lines[i].start >= alignment.lines[i - 1].start, `line ${i} monotonic`)
    }
  })
}

// digits normalize: 3 matches 三
{
  const digitLyrics = '[Verse]\n今天下午3点钟'
  const alignment = alignLyrics(digitLyrics, heard(['今天下午三点钟']))
  check('digits normalize to chinese numerals', () => {
    assert.ok(alignment.matchedRatio > 0.9)
    assert.equal(alignment.lines[0].matched, true)
  })
}

// Japanese sung lyrics: kana are lyric characters too; filtering them out used
// to leave only the few kanji, miss the 40% alignment threshold and disable karaoke.
{
  const japaneseLyrics = '[Verse]\n夜の風が街を抜ける\n涙を隠して歩く'
  const japaneseLines = ['夜の風が街を抜ける', '涙を隠して歩く']
  const alignment = alignLyrics(japaneseLyrics, heard(japaneseLines, { perChar: 0.18, gap: 1.4 }))
  check('japanese kana align for karaoke', () => {
    assert.equal(alignment.lines.length, 2)
    assert.ok(alignment.matchedRatio > 0.9)
    assert.ok(alignment.lines.every(line => line.matched))
    assert.ok(alignment.lines[0].start < alignment.lines[1].start)
  })
}

// The other lyric languages share the same path: Hangul and Cyrillic must not
// be filtered into silence either, and latin matching is case-insensitive.
{
  const multilingualLyrics = '[Verse]\n밤하늘을 걸어가요\nИду сквозь городской свет\nHello City Lights'
  const multilingualLines = ['밤하늘을 걸어가요', 'Иду сквозь городской свет', 'hello city lights']
  const alignment = alignLyrics(multilingualLyrics, heard(multilingualLines, { perChar: 0.12, gap: 0.8 }))
  check('korean cyrillic and latin lyrics align', () => {
    assert.equal(alignment.lines.length, 3)
    assert.ok(alignment.matchedRatio > 0.9)
    assert.ok(alignment.lines.every(line => line.matched))
  })
}

async function checkAsync(name, fn) {
  try { await fn(); results.push(['PASS', name]) } catch (error) { results.push(['FAIL', name, error.message]) }
}

// route: fake speech service mirroring the real service shape — listProviders
// carries info only; readiness lives in snapshot().
{
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createServer } = await import('node:http')
  const dataRoot = mkdtempSync(join(tmpdir(), 'dsh-lyric-route-'))
  process.env.DSH_HOME = dataRoot
  const rootUrl = new URL('../', import.meta.url)
  const host = await import(new URL('lib/index.js', rootUrl).href)

  const tokensFor = () => {
    const texts = ['今天下午三点钟', '阳光洒在窗台上']
    const tokens = []
    let t = 0.5
    for (const line of texts) { for (const c of [...line]) { tokens.push({ t, token: c }); t += 0.2 } t += 1 }
    return tokens
  }
  // Mirrors the real SpeechToText service: listProviders has no preparation,
  // snapshot() joins provider info with preparation plus the user selection.
  const speech = {
    listProviders: () => [{ id: 'sensevoice-local' }],
    snapshot: () => ({
      providers: [{ id: 'sensevoice-local', preparation: { phase: 'ready' } }],
      selection: { providerId: 'sensevoice-local', language: 'auto' },
    }),
    resolve: request => request,
    transcribe: async () => ({
      text: 'x', audioSeconds: 1, inferenceSeconds: 0.1,
      segments: [{ start: 0, end: 5, text: 'x', tokens: tokensFor() }],
    }),
  }
  const routes = host.makeRoutes({
    settings: { describe: () => [], mutate: async () => {}, writable: true },
    speech: () => speech,
  })
  const statusRoute = routes.find(row => row.path === '/api/dsh-imagegen/music/lyrics-timing/status')
  const timingRoute = routes.find(row => row.path === '/api/dsh-imagegen/music/lyrics-timing')
  const transcribeRoute = routes.find(row => row.path === '/api/dsh-imagegen/music/lyrics-timing/transcribe')
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const route = url.pathname.endsWith('/status') ? statusRoute : url.pathname.endsWith('/transcribe') ? transcribeRoute : timingRoute
    void route.handler(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = async (path, body) => await (await fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
  })).json()

  await checkAsync('status reads readiness from snapshot, never from listProviders', async () => {
    assert.notEqual(statusRoute, undefined)
    assert.equal(speech.listProviders()[0].preparation, undefined, 'the real service shape carries no preparation on listProviders')
    const status = await post('/api/dsh-imagegen/music/lyrics-timing/status')
    assert.equal(status.available, true)
    assert.equal(status.providerId, 'sensevoice-local')
    assert.equal(status.phase, 'ready', 'readiness comes from snapshot()')
  })

  await checkAsync('transcribe shifts one chunk and align persists validated segments', async () => {
    assert.notEqual(transcribeRoute, undefined)
    const lyrics = '[Verse]\n今天下午三点钟\n阳光洒在窗台上'
    const entries = await host.appendMusicHistory(
      { play: 'song', tier: 'standard', prompt: '测试', lyrics },
      [{ bytes: Buffer.from('4944330300000000000f0000000000000000', 'hex'), mime: 'audio/mpeg' }],
      { title: '对齐测试' },
    )
    const entryId = entries[0].id
    const wav = Buffer.alloc(44 + 32000 * 5)
    const chunk = await post('/api/dsh-imagegen/music/lyrics-timing/transcribe', { entryId, offsetSeconds: 108, wavBase64: wav.toString('base64') })
    assert.equal(chunk.ok, true)
    assert.ok(chunk.segments.length > 0)
    assert.equal(chunk.segments[0].tokens[0].t, 108.5, 'tokens shifted by the chunk offset')
    const answer = await post('/api/dsh-imagegen/music/lyrics-timing', { entryId, segments: chunk.segments })
    assert.equal(answer.ok, true)
    assert.equal(answer.lyricTiming.source, 'asr')
    assert.equal(answer.lyricTiming.providerId, 'sensevoice-local')
    assert.ok(answer.lyricTiming.lines.length >= 2)
    assert.ok(answer.lyricTiming.lines[0].start < answer.lyricTiming.lines[1].start)
    // segment validation: garbage shapes are refused
    for (const bad of [
      [{ start: NaN, end: 1, text: 'x', tokens: [] }],
      [{ start: 0, end: 1, text: 'x', tokens: [{ t: Infinity, token: 'x' }] }],
      [],
    ]) {
      const refused = await post('/api/dsh-imagegen/music/lyrics-timing', { entryId, segments: bad })
      assert.equal(refused.ok, false, 'invalid segments refused: ' + JSON.stringify(bad).slice(0, 60))
    }
    // offset: finite validation and the ±30 s clamp
    const wild = await post('/api/dsh-imagegen/music/lyrics-timing', { entryId, offsetSeconds: 99 })
    assert.equal(wild.lyricTiming.offsetSeconds, 30, 'offset clamped to +30')
    const clampedLow = await post('/api/dsh-imagegen/music/lyrics-timing', { entryId, offsetSeconds: -99 })
    assert.equal(clampedLow.lyricTiming.offsetSeconds, -30, 'offset clamped to -30')
    const nan = await post('/api/dsh-imagegen/music/lyrics-timing', { entryId, offsetSeconds: 'x' })
    assert.equal(nan.lyricTiming, undefined, 'non-number offset rejected before validation')
    const persisted = (await host.listMusicHistory()).find(row => row.id === entryId)
    assert.equal(persisted.lyricTiming.offsetSeconds, -30)
  })

  await new Promise(resolve => server.close(resolve))

  await checkAsync('client dedupe drops the repeated overlap half', async () => {
    // Simulate the client merge: chunk A covers [0,110), chunk B starts at 108;
    // tokens in [108,109) arrive in both and must survive exactly once.
    const chunkA = [{ start: 0, end: 110, text: 'a', tokens: [{ t: 108.5, token: 'X' }, { t: 109.5, token: 'Y' }] }]
    const chunkB = [{ start: 0, end: 5, text: 'b', tokens: [{ t: 108.4, token: 'X' }, { t: 109.6, token: 'Y' }, { t: 111.0, token: 'Z' }] }]
    const merged = []
    let cutoff = 0
    const chunks = [
      { offsetSeconds: 0, durationSeconds: 110, segments: chunkA },
      { offsetSeconds: 108, durationSeconds: 5, segments: chunkB },
    ]
    for (const [index, chunk] of chunks.entries()) {
      const ceiling = chunk.offsetSeconds + chunk.durationSeconds - 1
      const isLast = index === chunks.length - 1
      for (const segment of chunk.segments) {
        const tokens = segment.tokens.filter(token => token.t >= cutoff && (isLast || token.t < ceiling))
        if (tokens.length > 0) merged.push({ tokens })
      }
      cutoff = ceiling
    }
    const all = merged.flatMap(row => row.tokens.map(token => token.token + '@' + token.t))
    assert.deepEqual(all, ['X@108.5', 'Y@109.6', 'Z@111'], 'every overlapped token survives exactly once, split at the midpoint')
  })

  rmSync(dataRoot, { recursive: true, force: true })
}

let failed = 0
for (const [status, name, message] of results) {
  console.log(`${status} ${name}${message === undefined ? '' : ` — ${message}`}`)
  if (status === 'FAIL') failed++
}
if (failed > 0) { console.error(`${failed} alignment checks failed`); process.exit(1) }
console.log('LYRIC ALIGN CHECKS OK')
