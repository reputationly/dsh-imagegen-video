/**
 * Offline smoke suite for the local score-for-a-clip pipeline.
 *
 * Two layers, both offline:
 *
 *  - the PURE half (`bgmDurationPlan`, `buildBgmMixArgs`, `aspectRatioOf`,
 *    `canCopyVideoToMp4`) is asserted argument by argument, so the ffmpeg
 *    contract is pinned without ffmpeg installed;
 *  - the ROUTE half drives `MUSIC_API.mixVideo` with an INJECTED fake mixer, so
 *    the publish path, the video-history row and every error code are proven
 *    with no media tools and no network.
 *
 * What this proves:
 *
 *  B1  a silent clip in `mix` mode never references `[0:a]`
 *  B2  a clip with audio in `mix` mode mixes with the agreed levels and flags
 *  B3  `replace` maps the score only
 *  B4  a score shorter than the clip is looped
 *  B5  a score longer than the clip is trimmed, not looped
 *  B6  argv order is the documented one, picture copied, no scale/pad
 *  B7  the codec/container gate accepts h264/hevc mp4 and refuses vp9/av1
 *  B8  the produced clip lands in the video history with the SOURCE geometry
 *  B9  every failure is a distinguishable code, and none of them writes history
 *  B10 the source clip and the music history are never modified
 *
 * Run: node scripts/smoke-bgm.mjs
 */

import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCheckHarness } from './lib/check-harness.mjs'

const results = []
const check = createCheckHarness({ results })
const MP4 = Buffer.from('0000001c667479706d703432000000006d70343269736f6d', 'hex')
const MP3 = Buffer.from('4944330300000000000f0000000000000000', 'hex')

const dataRoot = mkdtempSync(join(tmpdir(), 'dsh-bgm-smoke-'))
process.env.DSH_HOME = dataRoot
const host = await import(new URL('../lib/index.js', import.meta.url).href)

/** One probe shaped the way the real ffprobe path produces it. */
const probeOf = (over = {}) => ({
  durationSeconds: 10,
  hasAudio: false,
  width: 1080,
  height: 1920,
  displayWidth: 1080,
  displayHeight: 1920,
  codecName: 'h264',
  formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
  ...over,
})

const plan = over => host.bgmDurationPlan({ videoSeconds: 10, videoHasAudio: false, musicSeconds: 12, mode: 'mix', ...over })
const argsOf = (input) => host.buildBgmMixArgs({
  videoPath: '/v/clip.mp4',
  musicPath: '/m/score.mp3',
  outputPath: '/out/scored.mp4',
  plan: plan(),
  ...input,
})
const filterOf = argv => argv[argv.indexOf('-filter_complex') + 1]

await check('B1 a silent clip is never read as [0:a]', async () => {
  const argv = argsOf()
  const filter = filterOf(argv)
  assert.equal(argv.includes('-filter_complex'), true)
  assert.equal(/\[0:a\]/.test(filter), false, 'the clip has no audio stream to reference')
  assert.equal(/amix/.test(filter), false, 'nothing to mix with')
  assert.match(filter, /^\[1:a\]atrim=0:10\.000,asetpts=PTS-STARTPTS,.*volume=1\.0\[aout\]$/)
})

await check('B2 a clip with audio is mixed at original 100% + score 40%', async () => {
  const filter = filterOf(argsOf({ plan: plan({ videoHasAudio: true }) }))
  assert.match(filter, /\[0:a\]aformat=[^;]*,volume=1\[orig\]/)
  assert.match(filter, /\[1:a\]atrim=0:10\.000,asetpts=PTS-STARTPTS,[^;]*,volume=0\.4\[bgm\]/)
  assert.match(filter, /\[orig\]\[bgm\]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0/)
  assert.match(filter, /alimiter=limit=0\.95\[aout\]$/)
  assert.equal(host.BGM_ORIGINAL_VOLUME, 1)
  assert.equal(host.BGM_MUSIC_VOLUME, 0.4)
})

await check('B3 replace maps the score even when the clip has audio', async () => {
  const filter = filterOf(argsOf({ plan: plan({ videoHasAudio: true, mode: 'replace' }) }))
  assert.equal(/\[0:a\]/.test(filter), false, 'replace drops the original track entirely')
  assert.equal(/amix/.test(filter), false)
  assert.match(filter, /volume=1\.0\[aout\]$/)
})

await check('B4 a short score is looped; a long one is trimmed', async () => {
  const short = argsOf({ plan: plan({ musicSeconds: 4 }) })
  const musicAt = short.lastIndexOf('-i')
  assert.deepEqual(short.slice(musicAt - 2, musicAt + 1), ['-stream_loop', '-1', '-i'], 'looping belongs to the MUSIC input only')
  assert.match(filterOf(short), /atrim=0:10\.000/)

  const long = argsOf({ plan: plan({ musicSeconds: 40 }) })
  assert.equal(long.includes('-stream_loop'), false, 'a score that already covers the clip is not looped')
  assert.match(filterOf(long), /atrim=0:10\.000/)
})

await check('B5 argv order copies the picture and never scales it', async () => {
  const argv = argsOf({ plan: plan({ musicSeconds: 4, videoHasAudio: true }) })
  assert.deepEqual(argv.slice(0, 2), ['-hide_banner', '-y'])
  assert.equal(argv[2], '-i')
  assert.equal(argv[3], '/v/clip.mp4', 'the clip is input 0')
  assert.deepEqual(argv.slice(-11, -1), ['-t', '10.000', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart'])
  assert.equal(argv[argv.indexOf('-map') + 1], '0:v:0')
  assert.equal(argv[argv.indexOf('-map', argv.indexOf('-map') + 1) + 1], '[aout]')
  assert.equal(argv.includes('scale'), false)
  assert.equal(argv.includes('pad'), false)
  assert.equal(/scale=|pad=/.test(argv.join(' ')), false)
  // `-t` is an output option: it must come after the mappings, not before -i.
  assert.equal(argv.indexOf('-t') > argv.lastIndexOf('-i'), true, '-t cuts the OUTPUT')
  assert.equal(argv[argv.length - 1], '/out/scored.mp4')
})

await check('B6 the fallback chain drops the limiter instead of changing levels', async () => {
  const fallback = argsOf({ limiter: 'volume', plan: plan({ videoHasAudio: true }) })
  const filter = filterOf(fallback)
  assert.equal(/alimiter/.test(filter), false, 'the retry must not name a filter the build lacks')
  assert.match(filter, /normalize=0,volume=0\.9\[aout\]$/, 'the substitute attenuates instead of pretending to limit')
})

await check('B7 only copy-compatible pictures are accepted', async () => {
  const accept = (codecName, formatName) => host.canCopyVideoToMp4({ codecName, formatName })
  assert.equal(accept('h264', 'mov,mp4,m4a,3gp,3g2,mj2'), true)
  assert.equal(accept('hevc', 'mov,mp4,m4a,3gp,3g2,mj2'), true, 'hevc inside mp4 is copyable')
  assert.equal(accept('vp9', 'matroska,webm'), false)
  assert.equal(accept('av1', 'matroska,webm'), false)
  assert.equal(accept('h264', 'matroska,webm'), false, 'the container matters as much as the codec')
  assert.equal(accept('', ''), false)
})

await check('B8 the plan refuses long clips and floors short ones', async () => {
  assert.deepEqual(host.planVideoBgm(probeOf({ durationSeconds: 3.2 })), { ok: true, durationSeconds: 5 })
  assert.deepEqual(host.planVideoBgm(probeOf({ durationSeconds: 12.4 })), { ok: true, durationSeconds: 13 })
  assert.equal(host.planVideoBgm(probeOf({ durationSeconds: 300 })).ok, true)
  const long = host.planVideoBgm(probeOf({ durationSeconds: 300.5 }))
  assert.equal(long.ok, false)
  assert.equal(long.code, 'video-too-long')
  const unsupported = host.planVideoBgm(probeOf({ codecName: 'vp9', formatName: 'matroska,webm' }))
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.code, 'bgm-unsupported-video')
})

await check('B9 aspect labels come from the display size', async () => {
  assert.equal(host.aspectRatioOf(1080, 1920), '9:16')
  assert.equal(host.aspectRatioOf(1920, 1080), '16:9')
  assert.equal(host.aspectRatioOf(1000, 1000), '1:1')
  assert.equal(host.aspectRatioOf(1920, 800), '12:5', 'an exact ratio stays exact')
  assert.equal(host.aspectRatioOf(1366, 768), '1.78:1', 'a ratio too large to reduce is reported as a decimal')
})

/** A mixer double: every step is scripted, so no media tool is involved. */
function fakeMixer(over = {}) {
  const calls = { probe: [], music: [], render: [] }
  return {
    calls,
    mixer: {
      available: () => true,
      describe: () => 'fake',
      probe: async url => {
        calls.probe.push(url)
        return { path: '/v/clip.mp4', probe: probeOf() }
      },
      probeAudioSeconds: async filePath => {
        calls.music.push(filePath)
        return 12.4
      },
      render: async input => {
        calls.render.push(input)
        return { bytes: MP4, mime: 'video/mp4', duration: 10, hasAudio: true, ...over }
      },
    },
  }
}

/** POST one body to the mix route and return its JSON envelope. */
async function mix(routes, payload) {
  const route = routes.find(row => row.kind === 'exact' && row.path === '/api/dsh-imagegen/music/mix-video')
  assert.notEqual(route, undefined, 'the mix route exists')
  const server = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/dsh-imagegen/music/mix-video`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    return await response.json()
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

const routesWith = mixer => host.makeRoutes({
  settings: { describe: () => [], mutate: async () => {}, writable: true },
  bgm: mixer,
})

/** One scored-done history entry, with the clip it was written for. */
const writeEntry = async (over = {}) => (await host.appendMusicHistory(
  {
    play: 'video-bgm',
    prompt: '温暖的弦乐',
    targetVideo: { url: '/api/dsh-imagegen/video/file/clip-0.mp4', mime: 'video/mp4', durationSeconds: 10, title: '镜头一', canvasId: 'canvas-9' },
    ...over,
  },
  [{ bytes: MP3, mime: 'audio/mpeg' }],
))[0]

await check('B10 the mix writes a NEW clip with the source geometry', async () => {
  const entry = await writeEntry()
  const { mixer, calls } = fakeMixer()
  const before = (await host.listVideoHistory()).length
  const response = await mix(routesWith(mixer), { musicEntryId: entry.id, mode: 'mix' })
  assert.equal(response.ok, true, JSON.stringify(response))
  assert.match(response.video.url, /^\/api\/dsh-imagegen\/video\/file\//)
  assert.equal(typeof response.entryId, 'string')

  const history = await host.listVideoHistory()
  assert.equal(history.length, before + 1, 'exactly one new clip')
  const created = history.find(row => row.id === response.entryId)
  assert.notEqual(created, undefined)
  assert.equal(created.resolution, '1080x1920', 'the source geometry is reported, not 1280x720')
  assert.equal(created.aspectRatio, '9:16')
  assert.equal(created.mode, 'compose')
  assert.equal(created.model, 'ffmpeg')
  assert.equal(created.seconds, 10)
  assert.match(created.prompt, /^配乐合成 · /, 'a distinctive prompt keeps the clip ledger from adopting it elsewhere')
  assert.equal(created.canvas.canvasId, 'canvas-9', 'the canvas lineage travels with the new clip')

  assert.equal(calls.probe[0], '/api/dsh-imagegen/video/file/clip-0.mp4')
  assert.equal(calls.render[0].plan.mixed, false, 'this fake clip is silent, so mix mode maps the score only')
  assert.equal(calls.render[0].plan.loopMusic, false, 'a 12.4s score already covers a 10s clip')
})

await check('B11 neither the source clip nor the music history is modified', async () => {
  const entry = await writeEntry()
  const { mixer } = fakeMixer()
  const musicBefore = await host.listMusicHistory()
  const clipsBefore = await host.listVideoHistory()
  const response = await mix(routesWith(mixer), { musicEntryId: entry.id, mode: 'replace' })
  assert.equal(response.ok, true, JSON.stringify(response))
  assert.deepEqual(await host.listMusicHistory(), musicBefore, 'the score is still there, byte for byte')
  const clipsAfter = await host.listVideoHistory()
  assert.equal(clipsAfter.length, clipsBefore.length + 1)
  for (const before of clipsBefore) {
    const after = clipsAfter.find(row => row.id === before.id)
    assert.deepEqual(after, before, 'an existing clip is never rewritten')
  }
})

await check('B12 every refusal is a distinguishable code and writes nothing', async () => {
  const entry = await writeEntry()
  const noTarget = (await host.appendMusicHistory({ play: 'song', prompt: '没有来源' }, [{ bytes: MP3, mime: 'audio/mpeg' }]))[0]
  const noAudio = (await host.appendMusicHistory(
    { play: 'video-bgm', prompt: '没有音频', targetVideo: { url: '/api/dsh-imagegen/video/file/clip-0.mp4' } },
    [],
  ))[0]
  const before = (await host.listVideoHistory()).length

  const missingEntry = await mix(routesWith(fakeMixer().mixer), { musicEntryId: 'nope', mode: 'mix' })
  assert.equal(missingEntry.code, 'music-not-found')

  const missingTarget = await mix(routesWith(fakeMixer().mixer), { musicEntryId: noTarget.id, mode: 'mix' })
  assert.equal(missingTarget.code, 'bgm-target-missing')

  const missingAudio = await mix(routesWith(fakeMixer().mixer), { musicEntryId: noAudio.id, mode: 'mix' })
  assert.equal(missingAudio.code, 'music-audio-missing')

  const badMode = await mix(routesWith(fakeMixer().mixer), { musicEntryId: entry.id, mode: 'whatever' })
  assert.equal(badMode.code, 'bad-request')

  const noTools = await mix(routesWith({
    available: () => false,
    describe: () => 'ffmpeg: not found',
    probe: async () => { throw new host.ClipBgmError('bgm-tools-missing', '需要 ffmpeg') },
    probeAudioSeconds: async () => 1,
    render: async () => { throw new Error('never reached') },
  }), { musicEntryId: entry.id, mode: 'mix' })
  assert.equal(noTools.code, 'bgm-tools-missing')

  const silentOutput = await mix(routesWith(fakeMixer({ hasAudio: false }).mixer), { musicEntryId: entry.id, mode: 'mix' })
  assert.equal(silentOutput.code, 'bgm-encode-failed', 'a result without an audio track is not success')
  assert.match(silentOutput.message, /音轨/)

  const drifted = await mix(routesWith(fakeMixer({ duration: 12.5 }).mixer), { musicEntryId: entry.id, mode: 'mix' })
  assert.equal(drifted.code, 'bgm-encode-failed', 'a result 2.5s off the clip is not success')
  assert.match(drifted.message, /相差过大/)

  assert.equal((await host.listVideoHistory()).length, before, 'no refusal wrote a clip')
})

await check('B13 a tool installed after start is picked up, and a dead path heals', async () => {
  let installed = false
  const mixer = host.createClipBgmMixer({ lookup: name => installed ? `/usr/bin/${name}` : undefined })
  assert.equal(mixer.available(), false, 'nothing resolved yet')
  installed = true
  assert.equal(mixer.available(), true, 'the next look sees the newly installed tool, without a restart')
  // A COMPLETE pair stays cached: that is the steady state, and re-stat-ing the
  // filesystem on every mix would be noise.
  installed = false
  assert.equal(mixer.available(), true, 'a complete pair stays cached')

  // The other direction: a cached path that no longer launches. The spawn failure
  // must read as "the tools are gone", not as a probe bug.
  const [clip] = await host.appendVideoHistory({
    id: 'bgm-tool-clip', createdAt: Date.now(), mode: 'text', model: 'smoke-fixture',
    prompt: 'tool check', aspectRatio: '16:9', resolution: '640x360', seconds: 1,
    files: [{ bytes: MP4, mime: 'video/mp4', duration: 1 }],
  })
  const broken = host.createClipBgmMixer({ lookup: () => '/nonexistent/ffprobe' })
  assert.equal(broken.available(), true, 'a lookup hit is trusted')
  const failure = await broken.probe(clip.videos[0].url).then(() => undefined, error => error)
  assert.equal(failure?.code, 'bgm-tools-missing', 'a binary that will not start is a tool problem')
  await host.removeVideoHistory(clip.id)

  // Only a spawn failure counts as "not installed". A timeout or an abort is a
  // run that did not finish, and must not send the user off to reinstall a tool
  // that is right there.
  assert.equal(host.isMissingToolFailure('ffprobe could not start: spawn ENOENT'), true)
  assert.equal(host.isMissingToolFailure('ffmpeg timed out after 600000ms'), false, 'a timeout is not a missing install')
  assert.equal(host.isMissingToolFailure('ffmpeg was cancelled'), false, 'an abort is not a missing install')
})

rmSync(dataRoot, { recursive: true, force: true })

for (const row of results) console.log(row)
if (results.some(row => row.startsWith('FAIL'))) process.exit(1)
console.log(`bgm smoke: ${results.length} checks passed`)
