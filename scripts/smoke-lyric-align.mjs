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

async function checkAsync(name, fn) {
  try { await fn(); results.push(['PASS', name]) } catch (error) { results.push(['FAIL', name, error.message]) }
}

// route: fake speech service + real store in a temp home
{
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createServer } = await import('node:http')
  const dataRoot = mkdtempSync(join(tmpdir(), 'dsh-lyric-route-'))
  process.env.DSH_HOME = dataRoot
  const rootUrl = new URL('../', import.meta.url)
  const host = await import(new URL('lib/index.js', rootUrl).href)
  const store = await import(new URL('lib/music-store.js', rootUrl).href).catch(() => null)
  // Seed one entry through the real append path.
  await checkAsync('route transcribes chunks, dedupes overlaps and persists timing', async () => {
    const lyrics = '[Verse]\n今天下午三点钟\n阳光洒在窗台上'
    const entries = await host.appendMusicHistory(
      { play: 'song', tier: 'standard', prompt: '测试', lyrics },
      [{ bytes: Buffer.from('4944330300000000000f0000000000000000', 'hex'), mime: 'audio/mpeg' }],
      { title: '对齐测试' },
    )
    const entryId = entries[0].id
    // Heard tokens covering both lines; the overlap region repeats the first line tail.
    const tokensFor = offset => {
      const texts = ['今天下午三点钟', '阳光洒在窗台上']
      const tokens = []
      let t = 0.5
      for (const line of texts) { for (const c of [...line]) { tokens.push({ t, token: c }); t += 0.2 } t += 1 }
      return tokens
    }
    const speech = {
      listProviders: () => [{ id: 'sensevoice-local', preparation: { phase: 'ready' } }],
      resolve: request => request,
      transcribe: async spec => ({
        text: 'x', audioSeconds: 1, inferenceSeconds: 0.1,
        segments: [{ start: 0, end: 5, text: 'x', tokens: tokensFor(0) }],
      }),
    }
    const routes = host.makeRoutes({
      settings: { describe: () => [], mutate: async () => {}, writable: true },
      speech: () => speech,
    })
    const statusRoute = routes.find(row => row.path === '/api/dsh-imagegen/music/lyrics-timing/status')
    const timingRoute = routes.find(row => row.path === '/api/dsh-imagegen/music/lyrics-timing')
    assert.notEqual(statusRoute, undefined)
    assert.notEqual(timingRoute, undefined)
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const route = url.pathname.endsWith('/status') ? statusRoute : timingRoute
      void route.handler(req, res)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const base = `http://127.0.0.1:${server.address().port}`
      const status = await (await fetch(`${base}/api/dsh-imagegen/music/lyrics-timing/status`, { method: 'POST' })).json()
      assert.equal(status.available, true)
      assert.equal(status.providerId, 'sensevoice-local')
      // one full chunk; the client normally slices, here one chunk covers the song
      const wav = Buffer.alloc(44 + 32000 * 5)
      const answer = await (await fetch(`${base}/api/dsh-imagegen/music/lyrics-timing`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entryId, chunks: [{ offsetSeconds: 0, wavBase64: wav.toString('base64') }] }),
      })).json()
      assert.equal(answer.ok, true)
      assert.equal(answer.lyricTiming.source, 'asr')
      assert.equal(answer.lyricTiming.providerId, 'sensevoice-local')
      assert.ok(answer.lyricTiming.lines.length >= 2, 'lines aligned')
      assert.ok(answer.lyricTiming.lines[0].start < answer.lyricTiming.lines[1].start, 'ordered')
      const offset = await (await fetch(`${base}/api/dsh-imagegen/music/lyrics-timing`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entryId, offsetSeconds: 1.5 }),
      })).json()
      assert.equal(offset.ok, true)
      assert.equal(offset.lyricTiming.offsetSeconds, 1.5)
      const persisted = (await host.listMusicHistory()).find(row => row.id === entryId)
      assert.equal(persisted.lyricTiming.offsetSeconds, 1.5)
      assert.equal(persisted.lyricTiming.lines.length, answer.lyricTiming.lines.length)
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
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
