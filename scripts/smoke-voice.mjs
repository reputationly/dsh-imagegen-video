/**
 * Offline smoke suite for the voice workbench.
 *
 * No gateway money is spent: `fetch` is stubbed in-process. ffmpeg is real,
 * because the collapse guard, upload normalisation and timeline mix are local
 * media contracts rather than JSON-shaped contracts.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCheckHarness } from './lib/check-harness.mjs'

const root = new URL('../', import.meta.url)
const results = []
const check = createCheckHarness({ results })
const dataRoot = mkdtempSync(join(tmpdir(), 'dsh-voice-smoke-'))
process.env.DSH_HOME = dataRoot
const mediaRoot = mkdtempSync(join(tmpdir(), 'dsh-voice-media-'))
const toneFile = join(mediaRoot, 'tone.wav')
const silentFile = join(mediaRoot, 'silent.wav')
execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-ac', '1', '-ar', '24000', toneFile])
execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono:d=4', silentFile])
const toneBytes = readFileSync(toneFile)
const silentBytes = readFileSync(silentFile)
const host = await import(new URL('lib/index.js', root).href)

function audioResponse(bytes, contentType = 'audio/wav') {
  return new Response(bytes, { status: 200, headers: { 'content-type': contentType } })
}

await check('V1 chunker keeps tags attached, respects family limits, and strips unsupported breeze tags', async () => {
  const longSentence = '这是一句没有句末停顿却故意写得很长很长很长很长很长很长很长很长很长很长的台词'
  const chunks = host.chunkSpeechText(`[愤怒]第一句。第二句！\n\n${longSentence}，后半句。`, 'drama')
  assert(chunks.length >= 2)
  assert.equal(chunks[0].text.startsWith('[愤怒]第一句'), true)
  assert(chunks.every(chunk => [...chunk.text].length <= 60))
  assert.equal(chunks.some(chunk => chunk.paragraphAfter), true)
  const newlineFirst = '春'.repeat(55)
  const newlineChunks = host.chunkSpeechText(`${newlineFirst}\n${'秋'.repeat(20)}`, 'drama')
  assert.equal(newlineChunks[0].text, newlineFirst, 'a newline is a packing boundary before the drama hard split')
  const breeze = host.mapSpeechTags('[笑]可以。[愤怒]不可以。[咳嗽]保留。', 'breeze')
  assert.equal(breeze.text.includes('[愤怒]'), false)
  assert.equal(breeze.text.includes('[笑]'), true)
  assert.equal(breeze.text.includes('[咳嗽]'), true)
  assert.match(breeze.warnings[0] ?? '', /已移除/)
  const drama = host.mapSpeechTags('[自由标签]保留。', 'drama')
  assert.equal(drama.text, '[自由标签]保留。')
  const shapedDrama = host.shapeSpeechChunk('你好。', 'drama', '耳语')
  assert.equal(shapedDrama.input, '[耳语]你好。')
  assert.equal(shapedDrama.instructions, undefined)
  const shapedBreeze = host.shapeSpeechChunk('你好。', 'breeze', '冷静')
  assert.equal(shapedBreeze.input, '你好。')
  assert.equal(shapedBreeze.instructions, '冷静')
})

await check('V2 script and SRT parsing preserve roles, narration, direction and cue warnings', async () => {
  const lines = host.parseVoiceScript('甲：你好。\n乙: [低声] 我在这里。\n\n没有角色的一句。\n')
  assert.equal(lines.length, 3)
  assert.equal(lines[0].role, '甲')
  assert.equal(lines[1].role, '乙')
  assert.equal(lines[1].direction, '低声')
  assert.equal(lines[2].role, '旁白')
  assert.equal(lines[1].paragraphAfter, true)
  const srt = host.parseVoiceSrt('1\n00:00:01,000 --> 00:00:03,000\n甲：第一句\n\n2\n00:00:02,000 --> 00:00:04,000\n乙：第二句\n')
  assert.equal(srt.lines.length, 2)
  assert.equal(srt.lines[0].start, 1)
  const timeline = host.computeDramaTimeline([
    { id: 'a', role: '甲', text: '第一句', start: 1, takeId: 'a:1' },
    { id: 'b', role: '乙', text: '第二句', start: 2, takeId: 'b:1' },
  ], new Map([['a', 3], ['b', 1]]))
  assert.equal(timeline.rows[0].start, 1)
  assert.equal(timeline.rows[1].start > 2, true, 'overrun pushes the following cue')
  assert(timeline.warnings.length > 0)
  const rendered = host.dramaSrt(timeline.rows.map(row => ({ text: row.line.text, role: row.line.role, start: row.start, end: row.end })))
  assert.match(rendered, /00:00:01,000 --> 00:00:04,000/)
  assert.match(rendered, /甲：第一句/)
})

await check('V3 price estimate and availability use the verified union contract', async () => {
  assert.equal(host.estimateSpeechPrice('tts2', 2, 3), 0.9)
  assert.equal(host.estimateSpeechPrice('tts3', 4, 2), 2.4)
  const availability = host.speechAvailability([], ['tts2', 'tts3'])
  assert.deepEqual(availability, { tts2: true, tts3: true })
  const catalogOnly = host.speechAvailability([{ model: 'tts3', operation: 'generate_speech' }], [])
  assert.deepEqual(catalogOnly, { tts2: false, tts3: true })
  const infos = host.speechModelInfos(availability)
  assert.equal(infos.find(row => row.id === 'tts2').maxChars, 300)
  assert.equal(infos.find(row => row.id === 'tts3').maxChars, 60)
  assert.equal(host.validateSpeechRequestShape({ text: 'x', candidates: 5 })?.includes('候选'), true)
})

await check('V4 engine request bodies isolate breeze design/clone and drama direction', async () => {
  const design = host.speechRequestBody({ model: 'tts2', text: '试读。', instructions: '年轻女声', seed: 7 })
  assert.equal(design.instructions, '年轻女声')
  assert.deepEqual(design.extra_params, { guidance_scale: 4 })
  const clone = host.speechRequestBody({ model: 'tts2', text: '[笑]试读。', instructions: '冷静', seed: 7, refAudio: 'data:audio/wav;base64,AA', refText: '原文' })
  assert.equal(clone.ref_audio, 'data:audio/wav;base64,AA')
  assert.deepEqual(clone.extra_params, { guidance_scale: 3 })
  const drama = host.speechRequestBody({ model: 'tts3', text: '试读。', instructions: '耳语', seed: 7 })
  assert.equal(drama.input, '[耳语]试读。')
  assert.equal(drama.instructions, undefined)
  assert.equal(drama.extra_params, undefined)
})

await check('V5 stubbed engine rejects non-audio 200, surfaces Chinese gateway errors, and retries collapse once', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) })
    if (calls.length === 1) return audioResponse(silentBytes)
    return audioResponse(toneBytes)
  }
  try {
    const output = await host.synthesizeSpeech({ apiUrl: 'http://upstream.test/v1', apiKey: 'sk-smoke' }, { model: 'tts3', text: '短句。', seed: 10 })
    assert.equal(calls.length, 2)
    assert.equal(calls[0].body.seed, 10)
    assert.equal(calls[1].body.seed, 11)
    assert.equal(output.attempts, 2)
    assert.equal(output.mime, 'audio/wav')
  } finally { globalThis.fetch = originalFetch }

  globalThis.fetch = async () => audioResponse(silentBytes)
  try {
    const collapsed = await host.synthesizeSpeech({ apiUrl: 'http://upstream.test/v1', apiKey: 'sk-smoke' }, { model: 'tts3', text: '这一句合成出来几乎是静音的。', seed: 20 })
    assert.equal(collapsed.attempts, 2, 'the guard retried exactly once before giving up')
    assert.equal(collapsed.suspectedCollapse, true, 'an exhausted retry is flagged instead of returned as a clean take')
  } finally { globalThis.fetch = originalFetch }

  globalThis.fetch = async () => new Response('{"error":{"message":"不是音频"}}', { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    await assert.rejects(() => host.synthesizeSpeech({ apiUrl: 'http://upstream.test/v1', apiKey: 'sk-smoke' }, { model: 'tts2', text: '短句。', collapseGuard: false }), error => error.code === 'not-audio')
  } finally { globalThis.fetch = originalFetch }

  globalThis.fetch = async () => new Response('{"error":{"message":"模型 tts2 合成文本超过字数上限 300"}}', { status: 400, headers: { 'content-type': 'application/json' } })
  try {
    await assert.rejects(() => host.synthesizeSpeech({ apiUrl: 'http://upstream.test/v1', apiKey: 'sk-smoke' }, { model: 'tts2', text: '短句。', collapseGuard: false }), /字数上限 300/)
  } finally { globalThis.fetch = originalFetch }
})

await check('V6 voice store normalizes upload references and enforces the 3–15 second rule', async () => {
  const voice = await host.createVoice({ name: '测试音色', source: 'clone', refText: '四秒测试音。', sourceFile: toneFile, tags: ['测试'] })
  assert.equal(voice.sampleRate, 24000)
  assert(voice.duration >= 3.8 && voice.duration <= 4.2)
  assert.match(voice.url, /voice-file/)
  const voices = await host.listVoices()
  assert(voices.some(row => row.id === voice.id))
  const reference = await host.voiceReferenceDataUri(voice.id)
  assert(reference.dataUri.startsWith('data:audio/wav;base64,'))
  const shortFile = join(mediaRoot, 'short.wav')
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-ac', '1', '-ar', '24000', shortFile])
  await assert.rejects(() => host.createVoice({ name: '太短', source: 'clone', refText: '短。', sourceFile: shortFile }), /3–15 秒/)
  await host.removeVoice(voice.id)
})

await check('V7 export ZIP carries mixdown, same-length stems, real SRT timing and manifest shape', async () => {
  const concatArgs = host.buildSpeechConcatArgs({ files: [toneFile, toneFile], sentenceGapMs: 250, paragraphGapMs: 600, outputFile: join(mediaRoot, 'joined.wav') })
  assert.equal(concatArgs.join(' ').includes(',ac=1'), false, 'filtergraphs use aformat; ac is only an output option')
  await host.concatSpeechFiles({ files: [toneFile, toneFile], sentenceGapMs: 250, paragraphGapMs: 600, outputFile: join(mediaRoot, 'joined.wav') })
  const joinedSeconds = await host.probeAudioDuration(join(mediaRoot, 'joined.wav'))
  assert(joinedSeconds > 8 && joinedSeconds < 8.5, `two 4s chunks plus a 250ms gap measure ${joinedSeconds}s`)
  const stemFile = join(mediaRoot, 'stem.wav')
  await host.renderDramaMix([
    { role: '甲', text: '第一句', file: toneFile, start: 0, duration: 4 },
    { role: '甲', text: '第二句', file: toneFile, start: 4.25, duration: 4 },
  ], stemFile, '甲')
  const stemSeconds = await host.probeAudioDuration(stemFile)
  assert(stemSeconds > 8 && stemSeconds < 8.5, `the rendered stem stays on the shared timeline (${stemSeconds}s)`)
  const rows = [
    { line: { id: 'a', role: '甲', text: '第一句', takeId: 'a:1' }, start: 0, end: 2, duration: 2 },
    { line: { id: 'b', role: '乙', text: '第二句', takeId: 'b:1' }, start: 2.25, end: 4.25, duration: 2 },
  ]
  const manifest = { version: 1, name: 'smoke', sampleRate: 44100, timeline: rows.map(row => ({ id: row.line.id, role: row.line.role, text: row.line.text, start: row.start, end: row.end, takeId: row.line.takeId })) }
  const zip = host.writeZipBuffer([
    { name: 'mixdown.wav', data: toneBytes },
    { name: 'stems/甲.wav', data: toneBytes },
    { name: 'stems/乙.wav', data: toneBytes },
    { name: 'subtitles.srt', data: Buffer.from(host.dramaSrt(rows), 'utf8') },
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest), 'utf8') },
  ])
  const zipFile = join(mediaRoot, 'drama.zip')
  writeFileSync(zipFile, zip)
  const entries = host.readZipDirectory(zip)
  const directory = entries.map(entry => entry.name)
  assert(directory.includes('mixdown.wav'))
  assert(directory.includes('stems/甲.wav'))
  assert(directory.includes('subtitles.srt'))
  assert(directory.includes('manifest.json'))
  const srtEntry = entries.find(entry => entry.name === 'subtitles.srt')
  const srt = host.readZipEntry(zip, srtEntry).toString('utf8')
  assert.match(srt, /00:00:02,250 --> 00:00:04,250/)
})

await check('V8 queue cancellation and unknown outcomes are never silently resubmitted', async () => {
  let runs = 0
  const queue = new host.SpeechTaskQueue(async (_request, signal) => {
    runs += 1
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 500)
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
    })
    return { audios: [], model: 'tts3', priceCny: 0.3 }
  }, 1)
  const first = queue.submit({ purpose: 'speak', model: 'tts3', text: '第一条', candidates: 1 })
  const second = queue.submit({ purpose: 'speak', model: 'tts3', text: '第二条', candidates: 1 })
  assert.equal(queue.cancel(second.id).status, 'cancelled')
  await new Promise(resolve => setTimeout(resolve, 30))
  const running = queue.get(first.id)
  if (running.status === 'running') assert.equal(queue.cancel(first.id).status, 'unknown')
  const before = runs
  assert.equal(queue.retry(first.id), undefined)
  assert.equal(runs, before, 'unknown outcomes are never auto-resubmitted')

  const hooks = {
    readPending: host.readPendingSpeechTasks,
    writePending: host.writePendingSpeechTask,
    removePending: host.removePendingSpeechTask,
  }
  let finishRun
  const persistentQueue = new host.SpeechTaskQueue(() => new Promise(resolve => { finishRun = resolve }), 1, hooks)
  const finished = persistentQueue.submit({ purpose: 'speak', model: 'tts3', text: '正常结束', candidates: 1 })
  for (let i = 0; i < 100 && (await host.readPendingSpeechTasks()).length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal((await host.readPendingSpeechTasks()).length, 1)
  const earlyRestore = await persistentQueue.restorePending()
  assert.equal(earlyRestore.restored, 0, 'a live in-process task is not mistaken for a crashed one')
  assert.equal((await host.readPendingSpeechTasks()).length, 1, 'the live crash sentinel survives the first queue poll')
  finishRun({ audios: [], model: 'tts3', priceCny: 0.3 })
  for (let i = 0; i < 100 && persistentQueue.get(finished.id)?.status !== 'completed'; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(persistentQueue.get(finished.id)?.status, 'completed')
  for (let i = 0; i < 100 && (await host.readPendingSpeechTasks()).length !== 0; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(await host.readPendingSpeechTasks(), [])

  await host.writePendingSpeechTask({ localTaskId: 'orphaned-speech-task', createdAt: 123, request: { purpose: 'speak', model: 'tts3', text: '宿主退出前正在合成', candidates: 1 } })
  const afterRestart = new host.SpeechTaskQueue(async () => ({ audios: [], model: 'tts3', priceCny: 0.3 }), 1, hooks)
  const restored = await afterRestart.restorePending()
  assert.equal(restored.restored, 1)
  const orphan = afterRestart.get('orphaned-speech-task')
  assert.equal(orphan.status, 'unknown')
  assert.match(orphan.error, /结果未知，可能已扣费/)
  assert.deepEqual(await host.readPendingSpeechTasks(), [])
})

await check('V9 packaged builtin voices have licensed origins, exact transcripts and normalized 3–15s wav assets', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../assets/voices/manifest.json', import.meta.url), 'utf8'))
  assert(manifest.voices.length >= 8)
  for (const voice of manifest.voices) {
    const designed = voice.origin.license === 'generated; see NOTICE'
    if (!designed) assert.match(voice.origin.license, /Apache-2\.0|MIT|Public domain|CC0|CC-BY/)
    assert(voice.refText.trim().length > 0)
    if (designed) {
      assert.equal(voice.origin.repo, 'designed with tts2 (Breeze TTS 2) via MaaS')
      assert(typeof voice.origin.designInstruction === 'string' && voice.origin.designInstruction.trim().length > 0)
    } else {
      assert.match(voice.origin.commit, /^[0-9a-f]{40}$/)
    }
    const file = new URL(`../assets/voices/${voice.id}/prompt.wav`, import.meta.url)
    assert(statSync(file).size > 20_000)
    assert(voice.duration >= 3 && voice.duration <= 15)
    assert.equal(voice.sampleRate, 24000)
  }
  const listed = await host.listBuiltinVoices()
  assert.equal(listed.length, manifest.voices.length)
  assert(listed.every(voice => voice.source === 'builtin'))
})

await check('V10 no-reference tts3 chains chunk 1 into later chunks and locks uncast drama roles', async () => {
  const runtime = new host.ImageGenerationRuntime(() => ({
    defaultChannelId: 'maas',
    channels: [{ id: 'maas', name: 'MaaS', apiUrl: 'http://upstream.test/v1', apiUrlFull: false, models: [], videoModels: [], apiKey: 'sk-smoke' }],
  }))
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) })
    return audioResponse(toneBytes)
  }
  try {
    const result = await runtime.runSpeech({ purpose: 'speak', model: 'tts3', text: '第一句台词。\n\n第二句台词。\n\n第三句台词。', candidates: 1, seed: 42 })
    assert.equal(result.chunkCount, 3)
    const speech = calls.filter(call => call.url.includes('/audio/speech')).map(call => call.body)
    assert.equal(speech.length, 3)
    assert.equal(speech[0].ref_audio, undefined, 'chunk 1 rolls the random voice')
    assert.equal(typeof speech[1].ref_audio, 'string', 'chunk 2 clones the chained first chunk')
    assert.equal(typeof speech[2].ref_audio, 'string', 'chunk 3 clones the chained first chunk')
    assert.equal(speech[1].ref_text, speech[0].input, 'the chain reference transcript is the exact sent text of chunk 1')
    assert.equal(speech[2].ref_text, speech[0].input)
    assert.equal(speech[1].ref_audio, speech[2].ref_audio, 'one candidate keeps one voice across all its chunks')

    calls.length = 0
    await runtime.runSpeech({ purpose: 'drama-line', model: 'tts3', text: '甲的第一句。', candidates: 1, seed: 43, projectId: 'smoke-project', lineId: 'line-1', role: '甲', lineNumber: 1 })
    const projects = await host.listVoiceProjects()
    const project = projects.find(row => row.id === 'smoke-project')
    assert(project !== undefined, 'the auto voice is persisted on the project')
    assert.equal(project.autoVoices['甲'].lineNumber, 1)
    assert(project.autoVoices['甲'].refText.includes('甲的第一句'), 'the locked transcript is the exact sent text')

    calls.length = 0
    await runtime.runSpeech({ purpose: 'drama-line', model: 'tts3', text: '甲的第二句。', candidates: 1, seed: 44, projectId: 'smoke-project', lineId: 'line-2', role: '甲', lineNumber: 2 })
    const secondLine = calls.filter(call => call.url.includes('/audio/speech')).map(call => call.body)
    assert.equal(secondLine.length >= 1, true)
    assert.equal(typeof secondLine[0].ref_audio, 'string', 'the second line of the locked role clones the first line instead of rolling again')
    assert.equal(secondLine[0].ref_text, project.autoVoices['甲'].refText)
  } finally { globalThis.fetch = originalFetch }
})

console.log(results.join('\n'))
rmSync(dataRoot, { recursive: true, force: true })
rmSync(mediaRoot, { recursive: true, force: true })
