/**
 * Rendered checks for the interactions the panel and its canvas own.
 *
 * The panel is mounted the way the shell mounts it -- through the `main#imagegen`
 * slot registration -- and then driven with real pointer, keyboard and change
 * events. Everything asserted here is a behaviour a user can lose without any
 * source-level trace: a marquee that eats a click on the empty-state cards, a
 * Space key that stops activating the focused button, a composer that ends up
 * inside the scrolling viewport.
 *
 * What it proves:
 *
 *   P1  the empty canvas offers six quick-start cards, and the first node
 *       removes them (they are an empty state, not chrome)
 *   P2  a background drag starts a marquee, a held Space/Control leaves the
 *       pointer to the pan gesture, and a `data-canvas-no-zoom` surface is
 *       never read as background
 *   P3  Space activates the focused control instead of arming the pan tool,
 *       and is still claimed on the canvas itself
 *   P4  the composer is outside the viewport, so a click on its margin cannot
 *       clear the selection that opened it
 *   P5  the shortcut table opens from the dock and from `?`, Escape closes it,
 *       and the undo control names its key
 *   P6  Escape closes the in-canvas video preview and the timeline editor
 *   P7  pinning an identity reaches the saved document, not just the badge
 *   P8  the trash restores each entry by its own id, states its count once, and
 *       says how many entries a purge will drop
 *   P9  the video studio offers the diagnostics record and the behaviour
 *       report even with zero tasks
 *   P10 the outfit form stays interactive when no draft can be read
 *   P11 one click on promo's submit issues exactly one generation
 *   P12 two touch pointers moving apart zoom in (pinch is the only zoom a touch
 *       device has)
 *   P13 the inspiration wall yields to a clip that is playing
 *
 * It drives the BUILT `lib/client.js`, so `pnpm build` has to have run
 * (`pnpm test` builds before this suite does). Offline and deterministic: every
 * host route is answered by the fetch stub below, no network or host process is
 * involved, and the jsdom window plus the temp data root are torn down at the
 * end of the file.
 *
 * Run: node scripts/smoke-panel-interactions.mjs   (from the package root)
 */

import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createCheckHarness } from './lib/check-harness.mjs'

const results = []

/**
 * Uncaught errors raised inside jsdom callbacks, captured where jsdom reports
 * them: React errors in an observer or an event handler are handed to the
 * window's virtual console as `jsdomError`, never rethrown into Node, so a
 * render that dies after the assertions would otherwise pass silently.
 */
const { VirtualConsole } = await import('jsdom')
const collectedConsole = new VirtualConsole()
const domErrors = []
collectedConsole.on('jsdomError', (error) => { domErrors.push(error) })

const check = createCheckHarness({ results })

/** The data root this suite points the plugin at, removed in the teardown below. */
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-imagegen-panel-'))

const cleanups = []

/* ------------------------------------------------------------------ fixture */

const { JSDOM } = await import('jsdom')
const dom = new JSDOM(
  '<!doctype html><html lang="zh-CN"><head></head><body>'
  + '<div data-pane="sidebar"><div class="logoRow"><button class="newSession">New session</button></div></div>'
  + '<div data-pane="conversation"><div data-slot="conversation"><div data-conversation-scroll></div></div></div>'
  + '<div class="smoke_centerCol">'
  + '<div data-slot="main" style="display: contents">'
  + '<div data-slot="main.conversation" style="display: contents"><div class="smoke_root" data-phase="hero"></div></div>'
  + '</div>'
  + '</div>'
  + '</body></html>',
  { pretendToBeVisual: true, virtualConsole: collectedConsole },
)
const jsdomWindow = dom.window
const jsdomDocument = dom.window.document
// jsdom defaults to `prerender`; visibilitychange checks are exercised as in a real tab.
Object.defineProperty(jsdomDocument, 'visibilityState', { configurable: true, get: () => 'visible' })

// jsdom ships no layout or observer machinery; the canvas measures itself, and
// react-flow reads both of these while placing nodes.
jsdomWindow.ResizeObserver = class {
  constructor (callback) { this.callback = callback }
  observe (target) { setTimeout(() => this.callback([{ target, contentRect: { width: 200, height: 100 }, borderBoxSize: [{ inlineSize: 200, blockSize: 100 }] }], this), 0) }
  unobserve () {}
  disconnect () {}
}
jsdomWindow.DOMMatrixReadOnly = class { constructor () { this.m11 = 1; this.m22 = 1; this.m41 = 0; this.m42 = 0; this.a = 1; this.d = 1; this.e = 0; this.f = 0 } }
jsdomWindow.DOMMatrix = jsdomWindow.DOMMatrixReadOnly
// jsdom does not implement media playback; the music player's transport calls
// would otherwise report "Not implemented" as uncaught errors. Playback itself
// is verified in the real-Chromium layout harness.
jsdomWindow.HTMLMediaElement.prototype.play = function play () { return Promise.resolve() }
jsdomWindow.HTMLMediaElement.prototype.pause = function pause () {}
jsdomWindow.Element.prototype.setPointerCapture = function setPointerCapture () {}
jsdomWindow.Element.prototype.releasePointerCapture = function releasePointerCapture () {}
jsdomWindow.Element.prototype.hasPointerCapture = function hasPointerCapture () { return true }
// A headless 2D context: the sketch and raster helpers must not throw on mount.
jsdomWindow.HTMLCanvasElement.prototype.getContext = function getContext (type) {
  if (type !== '2d') return null
  return {
    getImageData: () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 }),
    putImageData () {}, drawImage () {}, fillRect () {}, clearRect () {},
    save () {}, restore () {}, beginPath () {}, moveTo () {}, lineTo () {}, stroke () {},
    arc () {}, fill () {}, strokeRect () {}, fillText () {}, scale () {},
    measureText: () => ({ width: 8 }),
    strokeStyle: '', lineWidth: 1, font: '', textBaseline: '', textAlign: '', lineCap: '', lineJoin: '',
    fillStyle: '#000000', globalCompositeOperation: 'source-over',
  }
}
jsdomWindow.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,QUJD'

/** Confirmations the panel asked for, in order, and the answer it got. */
const confirmationMessages = []
let confirmationAnswer = false
jsdomWindow.confirm = (message) => {
  confirmationMessages.push(String(message ?? ''))
  return confirmationAnswer
}

const pngBytes = Buffer.from('89504e470d0a1a0a', 'hex')

/** Every request path the panel issued, for the "one click, one request" checks. */
const requestPaths = []

/** Gallery shelf + trash the panel reads. Two trash rows: one is restored, and
 *  the purge button must still be rendered for the second one afterwards. */
const galleryState = {
  entries: [
    {
      id: 'gallery-one', createdAt: 3, mode: 'text', model: 'gpt-image-2', prompt: 'gallery prompt',
      size: '1:1', quality: '2k', detail: '', n: 1,
      images: [{ url: '/api/dsh-imagegen/gallery/image/gallery.png', mime: 'image/png' }],
    },
  ],
  trash: [
    {
      id: 'gallery-trashed', createdAt: 2, deletedAt: 9, mode: 'text', model: 'gpt-image-2', prompt: 'trashed prompt',
      size: '1:1', quality: '2k', detail: '', n: 1,
      images: [{ url: '/api/dsh-imagegen/gallery/image/trashed.png', mime: 'image/png' }],
    },
    {
      id: 'gallery-trashed-2', createdAt: 1, deletedAt: 4, mode: 'text', model: 'gpt-image-2', prompt: 'older trashed prompt',
      size: '1:1', quality: '2k', detail: '', n: 1,
      images: [{ url: '/api/dsh-imagegen/gallery/image/trashed2.png', mime: 'image/png' }],
    },
  ],
}
/** Every gallery mutation the panel issued, in order. */
const galleryMutations = []

/** One image-history row for the drag-to-reference test. */
const historyImageSource = {
  id: 'history-drag-source', createdAt: 4000, mode: 'text', model: 'gpt-image-2',
  prompt: '历史里的白瓷杯', size: '1:1', quality: 'high', detail: 'high', n: 1,
  images: [{ url: '/api/dsh-imagegen/history/image/history-drag.png', mime: 'image/png' }],
}
const historyEntries = [historyImageSource]

/** The music history the panel reads, and everything it asked the host to do. */
const musicState = {
  /** One scored entry (has a target clip) and one plain song (has a score). */
  entries: [
    {
      id: 'entry-scored',
      createdAt: 20,
      title: '镜头一配乐',
      play: 'video-bgm',
      prompt: '温暖的弦乐',
      audios: [{ url: '/api/dsh-imagegen/music/file/entry-scored-0.mp3', mime: 'audio/mpeg', bytes: 16 }],
      targetVideo: { url: '/api/dsh-imagegen/video/file/clip-one-0.mp4', mime: 'video/mp4', durationSeconds: 10, title: '镜头一', canvasId: 'canvas-one' },
    },
    {
      id: 'entry-plain',
      createdAt: 10,
      title: '晚风',
      play: 'song',
      prompt: '温柔中文流行',
      vocalLanguage: 'ja',
      audios: [{ url: '/api/dsh-imagegen/music/file/entry-plain-0.mp3', mime: 'audio/mpeg', bytes: 16 }],
      scoreAbc: 'X:1\nT:Smoke\nM:4/4\nK:C\nC D E F|',
    },
  ],
  imports: [],
  submits: [],
  /** Every mix attempt, including the ones the host refused. */
  mixAttempts: [],
  /** Only the attempts the host accepted. */
  mixes: [],
  /** Set to an envelope body to make the next mix fail. */
  mixError: null,
  /** Set to an envelope body to make the next submit fail (a refused preflight). */
  submitError: null,
  /** URL the host reports for the next mixed clip (a check may point it elsewhere). */
  mixVideoUrl: '/api/dsh-imagegen/video/file/clip-scored-0.mp4',
}

/** Speech entries in the shared history; the voice panel reads the same rows. */
const speechState = {
  entries: [
    {
      id: 'voice-one', createdAt: 30, title: '晚风旁白', purpose: 'speak', model: 'tts3',
      text: '今晚的风很轻。', voiceId: 'voice-1', chunkCount: 1, candidates: 2,
      audios: [
        { url: '/api/dsh-imagegen/voice/file/voice-one-1.wav', mime: 'audio/wav', bytes: 2048, candidate: 1, duration: 2.4, chunks: 1 },
        { url: '/api/dsh-imagegen/voice/file/voice-one-2.wav', mime: 'audio/wav', bytes: 2048, candidate: 2, duration: 2.6, chunks: 1 },
      ],
    },
    {
      id: 'voice-two', createdAt: 15, title: '清晨播报', purpose: 'drama-final', model: 'tts3',
      text: '早上好。', roles: ['甲', '乙'], takeIds: ['voice-one:1'], chunkCount: 1, candidates: 1,
      audios: [{ url: '/api/dsh-imagegen/voice/file/voice-two-1.wav', mime: 'audio/wav', bytes: 2048, candidate: 1, duration: 3.1, chunks: 1 }],
    },
  ],
  removeCalls: 0,
  imports: [],
  mixes: [],
}

const voiceMixVideoCalls = []

/** Exact/layers studio submissions and the host tasks they create. */
const imageStudioSubmits = []
const imageStudioTasks = []
const designEnhanceCalls = []
let imageStudioTaskSeq = 0
const videoStudioSubmits = []

/** One finished clip in the unified history: opening it must NOT leave the
 *  inspiration wall painted over the player. */
const videoHistoryEntries = [{
  id: 'clip-one',
  createdAt: 6,
  mode: 'text',
  model: 'agnes-video-2.5-flash',
  prompt: 'a clip in the history',
  aspectRatio: '16:9',
  resolution: '720P',
  seconds: 5,
  videos: [{ url: '/api/dsh-imagegen/video/file/clip-one-0.mp4', mime: 'video/mp4', duration: 5 }],
}]

/** Music tasks the host reports. Mutable: the music checks seed one failed
 *  task whose fallback offer must stay free of price wording. */
const musicTasks = []

/** The canvas the host serves. Mutable: a check may empty it or add clips. */
const canvasDocument = {
  version: 2,
  id: 'canvas-one',
  title: 'Canvas one',
  revision: 1,
  viewport: { x: 0, y: 0, k: 1 },
  background: 'lines',
  nodes: [
    { id: 'node-image', type: 'image', title: '图片节点', x: 0, y: 0, width: 220, height: 180, metadata: { asset: { assetId: 'img.png', url: '/api/dsh-imagegen/canvas/asset/img.png', mime: 'image/png', bytes: 8, width: 32, height: 32, origin: 'upload' } } },
    { id: 'node-config', type: 'config', title: '生成配置', x: 300, y: 0, width: 320, height: 260, metadata: { config: { mode: 'text', model: 'gpt-image-2', prompt: 'a cat' } } },
  ],
  connections: [],
}
/** Documents the workspace persisted through `/canvas/save`. */
const canvasSaves = []

/** The gateway catalog: the panel's only model source. */
const gatewaySnapshot = {
  status: 'ready',
  version: 'smoke-v1',
  fetchedAt: 0,
  image: [
    { model: 'gpt-image-2', label: 'gpt-image-2', isDefault: true },
    { model: 'design2', label: 'Design 2', isDefault: false },
    { model: 'qwen-image-pro', label: 'Qwen Image Pro', isDefault: false },
    { model: 'design-layer-2', label: 'Design Layer 2 · 图片分层', isDefault: false },
  ],
  video: [{ model: 'agnes-video-2.5-flash', label: 'agnes-video-2.5-flash', isDefault: true }],
}
const configState = {
  enabled: true,
  announceToAgent: true,
  defaultModel: 'gpt-image-2',
  defaultVideoModel: 'agnes-video-2.5-flash',
}

const json = value => ({ ok: true, status: 200, json: async () => value, blob: async () => new jsdomWindow.Blob([]) })

let updateCheckResponse = { ok: true, update: { currentVersion: '1.35.0-suanli.4', latestVersion: '1.35.0-suanli.4', updateAvailable: false, releaseUrl: 'https://github.com/reputationly/dsh-imagegen-video/commits/dist', checkedAt: 1 } }

const fetchStub = async (input, init) => {
  const path = String(input)
  requestPaths.push(path)
  if (path.endsWith('/update/check')) return json(updateCheckResponse)
  if (path.endsWith('/gateway/catalog')) return json({ ok: true, snapshot: gatewaySnapshot })
  if (path.endsWith('/gateway/refresh')) return json({ ok: true, snapshot: gatewaySnapshot })
  if (path.endsWith('/settings/describe')) {
    return json({ ok: true, value: { namespaces: [{ ns: 'dsh-imagegen', value: configState, revision: 0, secrets: [] }], writable: true } })
  }
  if (path.endsWith('/outfit/draft')) return json({ ok: true, value: null })
  if (path.endsWith('/templates/sample')) {
    return json({
      ok: true,
      samples: [{
        sourceId: 'vibeui',
        case: { id: 1, title: 'Template poster', prompt: 'A reusable template prompt', category: 'Posters & Typography', categoryZh: '海报与排版', styles: [], scenes: [], sourceLabel: '@author', sourceUrl: '', githubUrl: '', image: '', featured: false },
      }],
    })
  }
  if (path.endsWith('/templates/list')) return json({ ok: true, sourceId: 'vibeui', cases: [], total: 0, origin: 'bundled', repository: '', fetchedAt: '' })
  if (path.endsWith('/templates/favorites/list')) return json({ ok: true, favorites: [] })
  if (path.endsWith('/video/tasks/list')) return json({ ok: true, tasks: [] })
  if (path.endsWith('/video/history/list')) return json({ ok: true, entries: videoHistoryEntries })
  if (path.endsWith('/music/tasks/list')) return json({ ok: true, tasks: musicTasks })
  if (path.endsWith('/music/history/list')) return json({ ok: true, entries: musicState.entries })
  if (path.endsWith('/voice/history/list')) return json({ ok: true, entries: speechState.entries.slice() })
  if (path.endsWith('/voice/history/remove')) {
    const body = JSON.parse(init.body)
    speechState.removeCalls += 1
    speechState.entries = speechState.entries.filter(entry => entry.id !== body.id)
    return json({ ok: true, entries: speechState.entries })
  }
  if (path.endsWith('/voice/history/clear')) {
    speechState.entries = []
    return json({ ok: true, entries: speechState.entries })
  }
  if (path.endsWith('/voice/tasks/list')) return json({ ok: true, tasks: [] })
  if (path.endsWith('/voice/voices/list')) return json({ ok: true, voices: [] })
  if (path.endsWith('/voice/projects/list')) return json({ ok: true, projects: [] })
  if (path.endsWith('/voice/models')) return json({ ok: true, models: [] })
  if (path.endsWith('/voice/canvas-import')) {
    const body = JSON.parse(init.body)
    speechState.imports.push(body)
    return json({
      ok: true,
      asset: {
        assetId: 'voice-audio-1', url: '/api/dsh-imagegen/canvas/asset/voice-audio-1', mime: 'audio/wav', bytes: 2048,
        width: 0, height: 0, kind: 'file', name: '配音-voice-one-1.wav', origin: 'generated', originId: 'voice-one',
      },
    })
  }
  if (path.endsWith('/voice/mix-music')) {
    const body = JSON.parse(init.body)
    speechState.mixes.push(body)
    const entry = {
      id: 'voice-bgm-test', createdAt: 60, title: '晚风旁白 · 配乐', purpose: 'speech-bgm', model: 'tts3',
      text: '今晚的风很轻。', voiceId: 'voice-1', chunkCount: 1, candidates: 1,
      audios: [{ url: '/api/dsh-imagegen/voice/file/voice-bgm-test-1.wav', mime: 'audio/wav', bytes: 2048, candidate: 1, duration: 2.4, chunks: 1 }],
    }
    speechState.entries.unshift(entry)
    return json({ ok: true, entryId: entry.id, entry })
  }
  if (path.endsWith('/voice/mix-video')) {
    voiceMixVideoCalls.push(JSON.parse(init.body))
    return json({ ok: true, entryId: 'voice-mix-video-1', video: { url: '/api/dsh-imagegen/video/file/mix-result-0.mp4', mime: 'video/mp4', duration: 5 } })
  }
  if (path.includes('/voice/file/')) {
    return { ok: true, status: 200, blob: async () => new jsdomWindow.Blob([new Uint8Array(1024)], { type: 'audio/wav' }) }
  }
  if (path.endsWith('/music/tasks/submit')) {
    const body = JSON.parse(init.body)
    musicState.submits.push(body)
    if (musicState.submitError !== null) return json({ ok: false, ...musicState.submitError })
    return json({ ok: true, task: { id: `music-task-${musicState.submits.length}`, status: 'queued', createdAt: 1, request: body, resultAvailable: false } })
  }
  if (path.endsWith('/music/tasks/cancel')) return json({ ok: true })
  if (path.endsWith('/music/canvas-import')) {
    musicState.imports.push(JSON.parse(init.body))
    return json({
      ok: true,
      asset: {
        assetId: 'audio-1', url: '/api/dsh-imagegen/canvas/asset/audio-1', mime: 'audio/mpeg', bytes: 16,
        width: 0, height: 0, kind: 'file', name: '晚风.mp3', origin: 'generated', originId: 'entry-plain',
      },
    })
  }
  if (path.endsWith('/music/mix-video')) {
    const body = JSON.parse(init.body)
    musicState.mixAttempts.push(body)
    if (musicState.mixError !== null) return json({ ok: false, ...musicState.mixError })
    musicState.mixes.push(body)
    return json({ ok: true, entryId: 'clip-scored', video: { url: musicState.mixVideoUrl, mime: 'video/mp4', duration: 10 } })
  }
  if (path.includes('/music/file/')) {
    return { ok: true, status: 200, blob: async () => new jsdomWindow.Blob([new Uint8Array(2048)], { type: 'audio/mpeg' }) }
  }
  if (path.endsWith('/history/list')) return json({ ok: true, entries: historyEntries })
  if (path.endsWith('/diagnostics/list')) return json({ ok: true, entries: [] })
  if (path.endsWith('/signals/report')) return json({ ok: true, report: { windowDays: 90, totals: {} } })
  if (path.endsWith('/signals/list')) return json({ ok: true, months: [], entries: [] })
  if (path.endsWith('/gallery/list')) return json({ ok: true, entries: galleryState.entries, trash: galleryState.trash })
  if (path.endsWith('/gallery/remove') || path.endsWith('/gallery/restore') || path.endsWith('/gallery/purge')) {
    galleryMutations.push({ path: path.split('/').pop(), body: init?.body ?? null })
    const name = path.split('/').pop()
    if (name === 'restore') {
      const restored = galleryState.trash.shift()
      if (restored !== undefined) galleryState.entries.push({ ...restored, deletedAt: undefined })
    }
    if (name === 'purge') galleryState.trash.length = 0
    return json({ ok: true, entries: galleryState.entries, trash: galleryState.trash })
  }
  if (path.endsWith('/canvas/list')) {
    return json({ ok: true, projects: [{ id: canvasDocument.id, title: canvasDocument.title, revision: canvasDocument.revision, nodeCount: canvasDocument.nodes.length, createdAt: 1, updatedAt: 1 }] })
  }
  if (path.endsWith('/canvas/read')) return json({ ok: true, document: canvasDocument })
  if (path.endsWith('/canvas/save')) {
    const payload = JSON.parse(init.body)
    canvasSaves.push(payload.document)
    return json({ ok: true, document: { ...payload.document, revision: payload.document.revision + 1 } })
  }
  if (path.endsWith('/canvas/skills/list')) {
    return json({ ok: true, skills: [], installed: [], agentAvailable: true, registryAvailable: true })
  }
  if (path.includes('/video/file/') || path.includes('/gallery/video-file/')) {
    return { ok: true, status: 200, blob: async () => new jsdomWindow.Blob([new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112])], { type: 'video/mp4' }) }
  }
  if (path.includes('/api/dsh-imagegen/history/image/')) {
    return { ok: true, status: 200, blob: async () => new jsdomWindow.Blob([new Uint8Array(pngBytes)], { type: 'image/png' }) }
  }
  if (path.endsWith('/dsh-imagegen/tasks/submit')) {
    const body = JSON.parse(init.body)
    if (body.workflow === 'design' || body.workflow === 'layers') {
      imageStudioSubmits.push(body)
      const id = `image-studio-task-${++imageStudioTaskSeq}`
      const still = { b64: pngBytes.toString('base64'), mime: 'image/png' }
      const images = body.workflow === 'layers'
        ? [
            { ...still, label: '合成图' },
            ...Array.from({ length: Number(body.layers) || 4 }, (_, index) => ({ ...still, label: `图层 ${index + 1}` })),
          ]
        : [still]
      imageStudioTasks.push({ id, status: 'completed', createdAt: 1, request: body, result: { images } })
      return json({ ok: true, task: { id, status: 'queued', createdAt: 1, request: body } })
    }
  }
  if (path.endsWith('/dsh-imagegen/tasks/list')) {
    return json({
      ok: true,
      tasks: imageStudioTasks.filter(task => !task.served).map(({ result, ...task }) => ({ ...task, resultAvailable: result !== undefined })),
    })
  }
  if (path.endsWith('/dsh-imagegen/tasks/get')) {
    const id = JSON.parse(init.body).id
    const task = imageStudioTasks.find(item => item.id === id)
    if (task !== undefined) {
      task.served = true
      return json({ ok: true, task })
    }
  }
  if (path.endsWith('/video/tasks/submit')) {
    const body = JSON.parse(init.body)
    videoStudioSubmits.push(body)
    return json({
      ok: true,
      task: { id: `video-studio-task-${videoStudioSubmits.length}`, status: 'queued', createdAt: 1, request: body },
    })
  }
  if (path.endsWith('/generate')) {
    return json({ ok: true, images: [{ mime: 'image/png', b64: pngBytes.toString('base64') }] })
  }
  if (path.endsWith('/prompt-enhance')) {
    const body = JSON.parse(init.body)
    if (body.mode === 'design') {
      designEnhanceCalls.push(body)
      return json({
        ok: true,
        prompt: JSON.stringify({
          canvas_settings: { aspect_ratio: body.aspectRatio || '1:1', ambient_lighting: 'soft studio light', image_style: 'modern editorial poster' },
          layers: [{
            description: 'Centered headline reading "精确生图" on a warm cream background.',
            coordinates: 'cx: 0.500, cy: 0.500, w: 0.700, h: 0.200',
            hierarchy_and_relation: 'topmost text block over the full-bleed background',
            color_specs: ['#F5EAD7', '#111111'],
          }],
        }, null, 2),
      })
    }
    return json({ ok: true, prompt: JSON.stringify({ title: '促销标题', body: '促销正文', tags: ['好物'] }) })
  }
  // Anything else: an empty, valid envelope. Listed explicitly so an unexpected
  // route shows up in `requestPaths` instead of crashing the run.
  return json({ ok: true, entries: [], tasks: [], projects: [], models: [], cases: [], favorites: [] })
}

/* -------------------------------------------------------------------- mount */

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
let handoff
const sandbox = {
  window: jsdomWindow,
  document: jsdomDocument,
  MutationObserver: jsdomWindow.MutationObserver,
  ResizeObserver: jsdomWindow.ResizeObserver,
  navigator: jsdomWindow.navigator,
  DOMMatrixReadOnly: jsdomWindow.DOMMatrixReadOnly,
  DOMMatrix: jsdomWindow.DOMMatrix,
  setTimeout: jsdomWindow.setTimeout.bind(jsdomWindow),
  clearTimeout: jsdomWindow.clearTimeout.bind(jsdomWindow),
  requestAnimationFrame: jsdomWindow.requestAnimationFrame?.bind(jsdomWindow) ?? (cb => setTimeout(() => cb(Date.now()), 0)),
  cancelAnimationFrame: jsdomWindow.cancelAnimationFrame?.bind(jsdomWindow) ?? clearTimeout,
  getComputedStyle: jsdomWindow.getComputedStyle?.bind(jsdomWindow),
  CustomEvent: jsdomWindow.CustomEvent,
  HTMLElement: jsdomWindow.HTMLElement,
  File: jsdomWindow.File,
  FileReader: jsdomWindow.FileReader,
  Blob: jsdomWindow.Blob,
  atob,
  btoa,
  Image: class SmokeImage {
    constructor () { this.naturalWidth = 0; this.naturalHeight = 0 }
    set src (value) { this._src = value; setTimeout(() => { this.naturalWidth = 64; this.naturalHeight = 64; this.onload?.() }, 0) }
    get src () { return this._src }
  },
  fetch: fetchStub,
  console,
}
if (!('window' in sandbox.window)) sandbox.window.window = sandbox.window
sandbox.window.__ModuleLoader__ = { load: handler => { handoff = handler } }
const vm = await import('node:vm')
vm.runInNewContext(source, sandbox, { filename: 'client.js' })
assert.ok(handoff !== undefined, 'the client bundle registered via __ModuleLoader__')

const conversationStub = {
  createDrafts: () => [],
  releaseDraftAttachments: () => {},
  input: {
    for: () => ({
      addAttachments: () => true,
      removeAttachment: () => {},
      state: { getSnapshot: () => ({ draft: '' }) },
      setDraft: () => {},
    }),
  },
}
/** Slot registrations the plugin makes; the suite renders the `main#imagegen` one. */
const registrations = []
const ctx = {
  effect (fn) { return fn() },
  provide () {},
  on () { return () => {} },
  get (name) {
    if (name === 'connection') return { isLoopback: true }
    if (name === 'conversation') return conversationStub
    if (name === 'sessions') {
      return {
        list: {
          getSnapshot: () => ({
            ids: ['session-smoke'],
            byId: { 'session-smoke': { sessionId: 'session-smoke', cwd: '/tmp/session-smoke', running: false, blank: false, agentAvailable: true, updatedAt: 0 } },
          }),
          subscribe: () => () => {},
        },
        scope: () => ({ sessionId: 'session-smoke' }),
      }
    }
    return undefined
  },
  locale: {
    register () {}, addLanguage () { return () => {} },
    getLocale () { return { active: 'zh', locales: [], revision: 0 } },
    subscribe () { return () => {} },
  },
  slots: {
    inject (key, callback) {
      const result = callback()
      if (result?.[Symbol.iterator]) for (const dispose of result) void dispose
      return () => {}
    },
    register (options, component) { registrations.push({ options, component }); return () => {} },
  },
}

// react-dom reads the bare `window`/`document` globals at render time, so the
// jsdom ones have to be in scope for the render.
const previousWindow = globalThis.window
const previousDocument = globalThis.document
globalThis.window = jsdomWindow
globalThis.document = jsdomDocument
cleanups.push(async () => {
  await new Promise(resolve => setTimeout(resolve, 25))
  jsdomWindow.close()
  await new Promise(resolve => setTimeout(resolve, 25))
  if (previousWindow === undefined) delete globalThis.window
  else globalThis.window = previousWindow
  if (previousDocument === undefined) delete globalThis.document
  else globalThis.document = previousDocument
})

const react = await import('react')
const moduleStubs = {
  'react': react,
  'react/jsx-runtime': await import('react/jsx-runtime'),
  'react-dom': await import('react-dom'),
  'react-dom/client': await import('react-dom/client'),
  '@deepseek-ai/dsh-client-ui-primitives': {
    Button: ({ variant, size, className, children, ...rest }) => react.createElement('button', { type: 'button', className, ...rest }, children),
    Pill: ({ active, className, children, onClick, ...rest }) => react.createElement(onClick ? 'button' : 'span', { type: 'button', className, ...(onClick !== undefined ? { onClick } : {}), ...rest }, children),
    SegmentedControl: ({ id, value, options, onChange, label, disabled = false, className }) =>
      react.createElement('div', { role: 'tablist', 'aria-label': label, className },
        options.map(option => react.createElement('button', {
          key: option.value,
          id: `${id}-${option.value}`,
          type: 'button',
          role: 'tab',
          'aria-selected': option.value === value,
          tabIndex: option.value === value ? 0 : -1,
          disabled: disabled || option.disabled === true,
          title: option.title,
          onClick: () => { if (option.value !== value) onChange(option.value) },
        }, option.label))),
    useModalLayer: () => {},
    IconListPenOutlineRegular: () => null,
    IconCloseOutlineRegular: () => null,
  },
  '@deepseek-ai/dsh-client-store': {
    createSnapshotStore: (initial) => {
      let snapshot = initial
      const listeners = new Set()
      return {
        getSnapshot: () => snapshot,
        set: (next) => { snapshot = next; for (const fn of [...listeners]) fn() },
        update: (mutator) => { const draft = { ...snapshot }; mutator(draft); snapshot = draft; for (const fn of [...listeners]) fn() },
        subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
      }
    },
  },
}
const exportsOf = handoff.factory((spec) => {
  const stub = moduleStubs[spec]
  if (stub === undefined) throw new Error(`unexpected require: ${spec}`)
  return stub
})

const waitUntil = async (predicate, timeout = 4000) => {
  const deadline = Date.now() + timeout
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
  return predicate()
}
const waitForSelector = async (scope, selector, timeout = 4000) => {
  const found = await waitUntil(() => scope.querySelector(selector) !== null, timeout)
  assert.ok(found, `selector did not render: ${selector}`)
}
const tick = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms))
const press = (target, key, extra = {}) => {
  const event = new jsdomWindow.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra })
  target.dispatchEvent(event)
  return event
}
const pointerDown = (target, extra = {}) => {
  const event = new jsdomWindow.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 5, clientY: 5, ...extra })
  target.dispatchEvent(event)
  return event
}

exportsOf.apply(ctx)

/** The rendered panel root; set by the mount check, used by every check after it. */
let view

await check('P0 the panel mounts through the shell\u2019s keyed main seat', async () => {
  const registered = await waitUntil(() => registrations.some(entry => entry.options.name === 'main' && entry.options.key === 'imagegen'))
  assert.ok(registered, 'the surface registers the keyed main seat')
  const seat = registrations.find(entry => entry.options.name === 'main' && entry.options.key === 'imagegen')
  assert.ok(seat !== undefined, 'the keyed main seat is addressable')
  const { createRoot } = await import('react-dom/client')
  view = jsdomDocument.createElement('div')
  jsdomDocument.body.append(view)
  const root = createRoot(view)
  root.render(react.createElement(seat.component))
  cleanups.push(async () => { root.unmount(); view.remove() })
  await waitForSelector(view, '[role="tablist"]')
})

/* -------------------------------------------------------------- the checks */

/** The mounted canvas workspace, or a failure saying why there is none. */
const canvasWorkspace = () => {
  const workspace = view.querySelector('[data-canvas-workspace]')
  assert.ok(workspace !== null, 'the canvas workspace is mounted')
  return workspace
}

/** Click a visible top-nav or 生图-playbook tab containing `text`. The grouped
 *  IA hides the image playbook row outside the 生图 shelf, so a test that asks
 *  for one of those workspaces first enters 生图 without changing the visible
 *  labels asserted elsewhere. */
const openWorkspace = async (text) => {
  const find = () => [...view.querySelectorAll('[role="tablist"] button')]
    .find(entry => (entry.textContent ?? '').includes(text))
  let button = find()
  if (button === undefined) {
    const primaryImage = [...view.querySelectorAll('[role="tablist"] button')]
      .find(entry => (entry.textContent ?? '').trim() === '生图')
    if (primaryImage !== undefined) {
      primaryImage.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true, cancelable: true }))
      await tick(120)
      button = find()
    }
  }
  assert.ok(button !== undefined, `the top nav offers 「${text}」`)
  button.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true, cancelable: true }))
  await tick(120)
}

/** Leave the canvas and come back: the workspace reads its document on mount,
 *  so a document change only reaches it through a remount. */
const remountCanvas = async () => {
  await openWorkspace('普通生图')
  await openWorkspace('无限画布')
  await waitForSelector(view, '[data-canvas-workspace]')
}

await check('P1 an empty canvas offers six quick-start cards and drops them after the first node', async () => {
  const savedNodes = canvasDocument.nodes
  const savedConnections = canvasDocument.connections
  canvasDocument.nodes = []
  canvasDocument.connections = []
  await remountCanvas()

  await waitForSelector(canvasWorkspace(), '[data-quick-card]')
  const cards = [...view.querySelectorAll('[data-canvas-workspace] [data-quick-card]')]
  assert.equal(cards.length, 6, 'empty canvas shows the six quick-start cards')

  const savesBefore = canvasSaves.length
  const textCard = cards.find(card => card.getAttribute('data-quick-card') === 'text')
  assert.ok(textCard !== undefined, 'the quick-start row offers a text card')
  textCard.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true, cancelable: true }))
  assert.ok(await waitUntil(() => view.querySelector('[data-canvas-workspace] [data-node-id]') !== null), 'clicking a quick card creates a node')
  assert.ok(await waitUntil(() => view.querySelector('[data-canvas-workspace] [data-quick-card]') === null), 'quick cards leave once the canvas has a node')
  assert.ok(await waitUntil(() => canvasSaves.length > savesBefore), 'the card lands in the saved document')

  canvasDocument.nodes = savedNodes
  canvasDocument.connections = savedConnections
  await remountCanvas()
})

await check('P2 holding Space or Control hands the pointer to the pan gesture', async () => {
  const viewportEl = canvasWorkspace().querySelector('[class*="viewport"]')
  assert.ok(viewportEl !== null, 'the canvas viewport is mounted')

  // Baseline first: with no key held, a drag on the background starts a marquee.
  // Without it the "pan must not claim the pointer" checks below could pass
  // because nothing claimed the pointer at all.
  const plain = pointerDown(viewportEl)
  assert.equal(plain.defaultPrevented, true, 'a plain background drag still starts the marquee')
  viewportEl.dispatchEvent(new jsdomWindow.MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 5, clientY: 5 }))
  await tick()

  for (const [label, key, code] of [['Space', ' ', 'Space'], ['Control', 'Control', 'ControlLeft']]) {
    jsdomWindow.dispatchEvent(new jsdomWindow.KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true }))
    await tick()
    const held = pointerDown(viewportEl)
    assert.equal(
      held.defaultPrevented,
      false,
      `holding ${label} leaves the pointer to d3-zoom, so the canvas can actually be dragged`,
    )
    viewportEl.dispatchEvent(new jsdomWindow.MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 5, clientY: 5 }))
    jsdomWindow.dispatchEvent(new jsdomWindow.KeyboardEvent('keyup', { key, code, bubbles: true }))
    await tick()
  }

  // A surface drawn on top of the canvas is marked `data-canvas-no-zoom`. The
  // marquee must not claim the pointer there: its preventDefault + capture
  // swallows the click of whatever the user actually aimed at.
  const dockSurface = canvasWorkspace().querySelector('[role="toolbar"]')
  assert.ok(dockSurface !== null, 'the dock is a no-zoom surface')
  const onControl = pointerDown(dockSurface)
  assert.equal(onControl.defaultPrevented, false, 'a pointerdown on a no-zoom surface is not treated as empty background')
})

await check('P3 Space on a focused control is left to the control, and claimed on the canvas', async () => {
  const dockButton = canvasWorkspace().querySelector('[role="toolbar"] button')
  assert.ok(dockButton !== null, 'the dock has a button to focus')
  const onButton = press(dockButton, ' ', { code: 'Space' })
  assert.equal(onButton.defaultPrevented, false, 'Space on a focused button is left to the button, not eaten by the pan tool')

  const viewportEl = canvasWorkspace().querySelector('[class*="viewport"]')
  assert.ok(viewportEl !== null, 'the canvas viewport is mounted')
  const onCanvas = press(viewportEl, ' ', { code: 'Space' })
  assert.equal(onCanvas.defaultPrevented, true, 'Space on the canvas background still arms the pan tool')
  jsdomWindow.dispatchEvent(new jsdomWindow.KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }))
  await tick()
})

await check('P4 the composer overlay stays outside the scrolling viewport', async () => {
  const configNode = view.querySelector('[data-node-id="node-config"]')
  assert.ok(configNode !== null, 'the config node is on the canvas')
  pointerDown(configNode)
  await waitUntil(() => view.querySelector('[data-canvas-no-zoom][class*="composer"]') !== null)
  const composer = view.querySelector('[data-canvas-no-zoom][class*="composer"]')
  assert.ok(composer !== null, 'selecting a config node opens its composer')
  // `=== null` rather than assert.equal: a failed equal() would run util.inspect
  // over a jsdom element, walking its React fiber until the process dies.
  assert.ok(composer.closest('[class*="viewport"]') === null, 'the composer sits outside the viewport, so its blank margin cannot clear the selection')
  pointerDown(composer)
  await tick(60)
  assert.ok(view.querySelector('[data-canvas-no-zoom][class*="composer"]') !== null, 'a pointerdown on the composer does not clear the selection that opened it')
})

await check('P5 the shortcut table opens from the dock and from the ? key, and the dock names its keys', async () => {
  const helpButton = [...canvasWorkspace().querySelectorAll('[role="toolbar"] button')]
    .find(button => (button.getAttribute('aria-label') ?? '') === '快捷键')
  assert.ok(helpButton !== undefined, 'the dock carries a shortcut entry')
  helpButton.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
  assert.ok(await waitUntil(() => view.querySelector('[data-shortcut-help]') !== null), 'the dock entry opens the shortcut table')
  const legend = view.querySelector('[data-shortcut-help]')
  assert.ok(legend.querySelectorAll('kbd').length >= 20, 'the table lists the real bindings, not a placeholder')
  press(jsdomWindow, 'Escape')
  assert.ok(await waitUntil(() => view.querySelector('[data-shortcut-help]') === null), 'Escape closes the shortcut table')

  const liveViewport = canvasWorkspace().querySelector('[class*="viewport"]')
  assert.ok(liveViewport !== null, 'the canvas viewport is still mounted')
  const question = press(liveViewport, '?')
  assert.ok(await waitUntil(() => view.querySelector('[data-shortcut-help]') !== null), '? opens the shortcut table too')
  assert.equal(question.defaultPrevented, true, '? is claimed by the table, not typed into the page')
  press(jsdomWindow, 'Escape')
  assert.ok(await waitUntil(() => view.querySelector('[data-shortcut-help]') === null), 'Escape closes the one ? opened')

  const undoLabel = [...canvasWorkspace().querySelectorAll('[role="toolbar"] button')]
    .map(button => button.getAttribute('aria-label') ?? '')
    .find(label => label.startsWith('撤销')) ?? ''
  assert.ok(undoLabel.includes('Ctrl/⌘+Z'), `the undo control names its key (got "${undoLabel}")`)
})

await check('P6 Escape closes the in-canvas video preview and the timeline editor', async () => {
  const savedNodes = canvasDocument.nodes
  canvasDocument.nodes = [
    ...savedNodes,
    { id: 'node-clip', type: 'video', title: 'clip.mp4', x: 0, y: 1200, width: 260, height: 160, metadata: { video: { url: 'data:video/mp4;base64,AAAA', mime: 'video/mp4', width: 320, height: 240, duration: 2 }, status: 'success' } },
    { id: 'node-clip-2', type: 'video', title: 'clip-2.mp4', x: 300, y: 1200, width: 260, height: 160, metadata: { video: { url: 'data:video/mp4;base64,AAAA', mime: 'video/mp4', width: 320, height: 240, duration: 3 }, status: 'success' } },
  ]
  await remountCanvas()
  await waitForSelector(canvasWorkspace(), '[data-node-id="node-clip"]')

  const clipNode = view.querySelector('[data-node-id="node-clip"]')
  const previewButton = [...clipNode.querySelectorAll('button')]
    .find(button => (button.getAttribute('aria-label') ?? '') === '放大预览')
  assert.ok(previewButton !== undefined, 'the clip node offers the in-canvas preview')
  previewButton.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true, cancelable: true }))
  await waitForSelector(view, '[data-video-preview]')
  press(jsdomWindow, 'Escape')
  assert.ok(await waitUntil(() => view.querySelector('[data-video-preview]') === null), 'Escape closes the in-canvas video preview')

  const timelineButton = canvasWorkspace().querySelector('[data-dock-item][data-label="时间线编辑"] button')
  assert.ok(timelineButton !== null, 'the dock carries a timeline entry')
  timelineButton.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
  assert.ok(await waitUntil(() => view.querySelector('[data-timeline-panel]') !== null), 'the timeline entry opens the editor')
  press(jsdomWindow, 'Escape')
  assert.ok(await waitUntil(() => view.querySelector('[data-timeline-panel]') === null), 'Escape closes the timeline editor')

  canvasDocument.nodes = savedNodes
  await remountCanvas()
})

await check('P7 pinning an identity reaches the saved document', async () => {
  await waitForSelector(canvasWorkspace(), '[data-node-id="node-image"]')
  const castNode = view.querySelector('[data-node-id="node-image"]')
  const savesBefore = canvasSaves.length
  castNode.dispatchEvent(new jsdomWindow.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))
  assert.ok(await waitUntil(() => view.querySelector('[role="menu"]') !== null), 'the node menu opens')
  const pinRow = [...view.querySelectorAll('[role="menu"] button[role="menuitem"]')]
    .find(button => (button.textContent ?? '').includes('钉为身份参考'))
  assert.ok(pinRow !== undefined, 'the node menu offers the identity pin')
  pinRow.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true, cancelable: true }))
  assert.ok(await waitUntil(() => view.querySelector('[data-cast-dialog]') !== null), 'the pin opens the naming dialog')
  view.querySelector('[data-cast-save]').dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true, cancelable: true }))
  assert.ok(await waitUntil(() => view.querySelector('[data-cast-badge]') !== null), 'the node shows it is pinned')
  assert.ok(
    await waitUntil(() => canvasSaves.slice(savesBefore).some(saved =>
      saved.nodes.some(node => node.id === 'node-image' && node.metadata?.cast?.role === 'character'))),
    'the pin reaches the saved document',
  )
})

await check('P8 the trash restores by its own id, states the count once, and says how many a purge will drop', async () => {
  await openWorkspace('素材库')
  await waitForSelector(view, '[data-gallery-trash-toggle]')
  const toggle = view.querySelector('[data-gallery-trash-toggle]')
  assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'the trash starts collapsed')
  toggle.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
  assert.ok(await waitUntil(() => view.querySelector('[data-gallery-trash]') !== null), 'opening the toggle renders the trash section')

  const section = view.querySelector('[data-gallery-trash]')
  // The heading is the toggle itself; printing the count again inside the body
  // reads as duplicated copy.
  assert.equal(section.querySelectorAll('strong').length, 0, 'the open trash does not repeat the count heading it already sits under')
  const restoreIds = [...section.querySelectorAll('[data-gallery-restore]')].map(button => button.getAttribute('data-gallery-restore'))
  assert.deepEqual(restoreIds, ['gallery-trashed', 'gallery-trashed-2'], 'every trashed row carries its own id, not one repeated id')

  // A purge that the user declines must not reach the host, and the question it
  // asked has to name how many entries go.
  confirmationAnswer = false
  const messagesBefore = confirmationMessages.length
  section.querySelector('[data-gallery-purge]').dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
  await tick(60)
  assert.equal(galleryMutations.some(entry => entry.path === 'purge'), false, 'a declined purge reaches nothing')
  assert.equal(confirmationMessages.length, messagesBefore + 1, 'emptying the trash asks before it drops anything')
  assert.ok(
    (confirmationMessages.at(-1) ?? '').includes(String(galleryState.trash.length)),
    `the purge confirmation states how many entries will go (got "${confirmationMessages.at(-1) ?? ''}")`,
  )

  const restoreButton = view.querySelector('[data-gallery-restore="gallery-trashed"]')
  assert.ok(restoreButton !== null, 'the trash row offers a restore button for its own id')
  restoreButton.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
  assert.ok(await waitUntil(() => galleryMutations.some(entry => entry.path === 'restore')), 'restore reached the host')
  assert.equal(JSON.parse(galleryMutations.find(entry => entry.path === 'restore').body).id, 'gallery-trashed', 'restore names the trashed entry')
})

await check('P9 the video studio always offers the diagnostics record and the behaviour report', async () => {
  await openWorkspace('普通生图')
  await openWorkspace('视频')
  await waitForSelector(view, '[data-diagnostics-button]')
  // Zero tasks is the state a fresh install is in, and it is the one the entry
  // used to vanish in: nothing else on this surface opens the record.
  assert.equal(view.querySelectorAll('[data-diagnostics-button]').length, 1, 'the video studio renders exactly one diagnostics entry')
  assert.equal(view.querySelectorAll('[data-signals-button]').length, 1, 'the video studio renders exactly one behaviour-report entry')
  const diagnostics = view.querySelector('[data-diagnostics-button]')
  diagnostics.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
  assert.ok(await waitUntil(() => requestPaths.some(path => path.endsWith('/diagnostics/list'))), 'the entry opens the diagnostics record without any task row present')
})

await check('P10 the outfit form is interactive when its draft read fails', async () => {
  await openWorkspace('服饰穿戴')
  await waitForSelector(view, '[data-outfit]')
  const outfit = view.querySelector('[data-outfit]')
  const fieldset = outfit.querySelector('fieldset')
  assert.ok(fieldset !== null, 'the outfit form has a fieldset')
  assert.equal(fieldset.disabled, false, 'the outfit form is interactive, not stuck waiting on a draft read')
  const modeGroup = outfit.querySelector('[role="radiogroup"][aria-label="搭配模式"]')
  assert.ok(modeGroup !== null, 'the outfit form offers a mode switch')
  const characterMode = [...modeGroup.querySelectorAll('button[role="radio"]')].find(button => (button.textContent ?? '').trim() === '角色搭配')
  assert.ok(characterMode !== undefined, 'the character mode is offered')
  assert.equal(characterMode.closest('fieldset')?.disabled ?? true, false, 'the mode pills sit in an enabled fieldset before they are clicked')
})

await check('P11 one click on promo\u2019s submit issues exactly one generation', async () => {
  await openWorkspace('带货图文')
  await waitForSelector(view, '[data-promo]')
  const promo = view.querySelector('[data-promo]')
  const nameField = promo.querySelector('input[placeholder="商品名称"]')
  assert.ok(nameField !== null, 'the promo workspace offers a product-name field')
  const setInput = Object.getOwnPropertyDescriptor(jsdomWindow.HTMLInputElement.prototype, 'value').set
  setInput.call(nameField, '测试保温杯')
  nameField.dispatchEvent(new jsdomWindow.Event('input', { bubbles: true }))
  await tick(60)
  const submit = promo.querySelector('button[type="submit"]')
  assert.ok(submit !== null, 'the promo submit button is rendered')
  assert.equal(submit.disabled, false, 'the submit enables once a product name exists')
  const before = requestPaths.filter(path => path.endsWith('/generate')).length
  submit.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true, cancelable: true }))
  await tick(150)
  const after = requestPaths.filter(path => path.endsWith('/generate')).length
  assert.equal(after - before, 1, `one click on promo's submit must issue one generation, not ${after - before}`)
})

await check('P12 two touch pointers moving apart zoom in', async () => {
  await openWorkspace('无限画布')
  await waitForSelector(canvasWorkspace(), '[class*="viewport"]')
  const viewportEl = canvasWorkspace().querySelector('[class*="viewport"]')
  const zoomPercent = () => Number((canvasWorkspace().querySelector('[class*="zoomValue"]')?.textContent ?? '0').replace('%', ''))
  const before = zoomPercent()
  // jsdom has no PointerEvent: the handler reads clientX/clientY/pointerId/
  // pointerType off the event, so a MouseEvent carrying those fields drives the
  // same code path.
  const touch = (type, id, x, y) => {
    const event = new jsdomWindow.MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 })
    Object.assign(event, { pointerId: id, pointerType: 'touch' })
    viewportEl.dispatchEvent(event)
    jsdomWindow.dispatchEvent(event)
  }
  touch('pointerdown', 901, 100, 100)
  touch('pointerdown', 902, 200, 100)
  touch('pointermove', 902, 400, 100)
  await tick(80)
  assert.ok(zoomPercent() > before, `two touch pointers moving apart zoom in (${before}% -> ${zoomPercent()}%)`)
  touch('pointerup', 902, 400, 100)
  touch('pointerup', 901, 100, 100)
  await tick()
})

await check('P13 the inspiration wall is not drawn over a clip that is playing', async () => {
  await openWorkspace('普通生图')
  // The unified history loads from the host after the workspace renders, so the
  // clip row is awaited rather than read straight off the first paint.
  await waitForSelector(view, '[data-video-row]')
  const clipRow = view.querySelector('[data-video-row]')
  assert.ok(clipRow !== null, 'the clip row is in the unified history')
  clipRow.querySelector('[data-dsh-imagegen-history-main]').dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true, cancelable: true }))
  await waitForSelector(view, '[data-video-board]')
  assert.equal(
    view.querySelector('[aria-label="灵感案例"]') === null,
    true,
    'the inspiration wall yields to a clip that is on the board',
  )
})

await check('P14 the music workbench never renders prices or cost wording', async () => {
  musicTasks.length = 0
  await openWorkspace('音乐')
  await waitForSelector(view, '[data-music-workspace]')
  const workspace = () => view.querySelector('[data-music-workspace]')
  const costPattern = /¥|价格|免费|付费|\$\d|USD|CNY/
  const click = (button) => { button.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true, cancelable: true })) }
  const modeButtons = () => [...workspace().querySelectorAll('nav button')]

  // Every play mode, with both tier cards and both cover-mode cards exercised.
  for (const mode of ['写歌', '配乐', '改编', '改谱']) {
    const modeButton = modeButtons().find(button => (button.textContent ?? '').includes(mode))
    assert.ok(modeButton !== undefined, `the music rail offers 「${mode}」`)
    click(modeButton)
    await tick(80)
    assert.equal(costPattern.test(workspace().textContent ?? ''), false, `「${mode}」 renders no price or cost wording`)
    assert.equal((workspace().textContent ?? '').includes('预计'), false, `「${mode}」 renders no price estimate wording`)
  }
  // Back in song mode both tiers render without a price span.
  click(modeButtons().find(button => (button.textContent ?? '').includes('写歌')))
  await tick(80)
  const tierCards = [...workspace().querySelectorAll('[class*="tierCard"]')]
  assert.ok(tierCards.length >= 2, 'the song form keeps both tier cards')
  for (const card of tierCards) {
    click(card)
    await tick(60)
    assert.equal(costPattern.test(workspace().textContent ?? ''), false, 'tier switch renders no price')
  }
  // Cover mode: both cover-mode cards.
  click(modeButtons().find(button => (button.textContent ?? '').includes('改编')))
  await tick(80)
  const coverCards = [...workspace().querySelectorAll('[class*="tierCard"]')]
  assert.ok(coverCards.length >= 2, 'the cover form keeps both mode cards')
  for (const card of coverCards) {
    click(card)
    await tick(60)
    assert.equal(costPattern.test(workspace().textContent ?? ''), false, 'cover-mode switch renders no price')
  }

  // The submit button carries no price in any mode.
  click(modeButtons().find(button => (button.textContent ?? '').includes('写歌')))
  await tick(80)
  const submitText = workspace().querySelector('footer button')?.textContent ?? ''
  assert.equal(submitText.trim(), '生成歌曲', `the submit label is plain (got "${submitText.trim()}")`)

  // Master-tier submit must not ask for a price confirmation any more.
  click(tierCards[0])
  await tick(60)
  const setTextarea = Object.getOwnPropertyDescriptor(jsdomWindow.HTMLTextAreaElement.prototype, 'value').set
  const promptArea = workspace().querySelector('#music-prompt')
  setTextarea.call(promptArea, 'smoke 测试歌曲')
  promptArea.dispatchEvent(new jsdomWindow.Event('input', { bubbles: true }))
  const lyricsArea = workspace().querySelector('#music-lyrics')
  setTextarea.call(lyricsArea, '[Verse]\n烟雾测试歌词')
  lyricsArea.dispatchEvent(new jsdomWindow.Event('input', { bubbles: true }))
  await tick(60)
  const masterCard = [...workspace().querySelectorAll('[class*="tierCard"]')].find(card => (card.textContent ?? '').includes('成曲'))
  assert.ok(masterCard !== undefined, 'the master tier card is rendered')
  click(masterCard)
  await tick(60)
  const confirmsBefore = confirmationMessages.length
  const submitButton = workspace().querySelector('footer button')
  submitButton.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true, cancelable: true }))
  await tick(120)
  assert.equal(confirmationMessages.length, confirmsBefore, 'master submit no longer opens a price confirmation')
  assert.ok(await waitUntil(() => requestPaths.some(path => path.endsWith('/music/tasks/submit'))), 'the master submit reaches the host directly')

  // A failed task offers the backup route with no price in label or confirm.
  musicTasks.push({
    id: 'music-failed-smoke',
    request: { play: 'song', tier: 'standard', prompt: '失败的烟雾测试', priceCny: 0.12 },
    status: 'failed',
    createdAt: 1,
    startedAt: 1,
    finishedAt: 2,
    error: 'smoke failure',
  })
  await openWorkspace('普通生图')
  await openWorkspace('音乐')
  await waitForSelector(view, '[data-music-workspace]')
  const alternateButton = await waitUntil(() => [...workspace().querySelectorAll('button')].find(button => (button.textContent ?? '').includes('备用方案')) !== undefined, 4000)
    ? [...workspace().querySelectorAll('button')].find(button => (button.textContent ?? '').includes('备用方案'))
    : undefined
  assert.ok(alternateButton !== undefined, 'the failed task offers the backup route')
  assert.equal(costPattern.test(alternateButton.textContent ?? ''), false, 'the backup button carries no price')
  assert.equal((alternateButton.textContent ?? '').trim(), '备用方案', 'the backup button label is plain')
  const alternateConfirmsBefore = confirmationMessages.length
  click(alternateButton)
  await tick(80)
  assert.equal(confirmationMessages.length, alternateConfirmsBefore + 1, 'the backup route still warns before submitting')
  const alternateMessage = confirmationMessages.at(-1) ?? ''
  assert.equal(/¥|价格|\d+(\.\d+)?\s*元|price/i.test(alternateMessage), false, `the backup warning carries no price (got "${alternateMessage}")`)
  assert.ok(alternateMessage.includes('精确时长'), 'the backup warning still names the controls that can be lost')
  // video-bgm mode, entered the way a user enters it: a clip node's 「配乐」 button.
  canvasDocument.nodes = [
    ...canvasDocument.nodes.filter(entry => entry.type !== 'video'),
    {
      id: 'node-p14-clip', type: 'video', title: '镜头一', x: 0, y: 400, width: 240, height: 160,
      metadata: { status: 'success', video: { url: '/api/dsh-imagegen/video/file/p14-clip.mp4', mime: 'video/mp4', duration: 10 } },
    },
  ]
  await remountCanvas()
  await waitForSelector(view, '[data-node-id="node-p14-clip"]')
  const p14Clip = view.querySelector('[data-node-id="node-p14-clip"]')
  const bgmButton = [...p14Clip.querySelectorAll('button')]
    .find(entry => (entry.getAttribute('aria-label') ?? entry.getAttribute('title') ?? '') === '配乐')
  assert.ok(bgmButton !== undefined, 'the clip node offers 「配乐」')
  bgmButton.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true, cancelable: true }))
  await waitForSelector(view, '[data-video-bgm-source]')
  await tick(80)
  assert.equal(costPattern.test(workspace().textContent ?? ''), false, '「视频配乐」 renders no price or cost wording')
  assert.equal((workspace().textContent ?? '').includes('预计'), false, '「视频配乐」 renders no price estimate wording')
  const bgmSubmitText = workspace().querySelector('footer button')?.textContent ?? ''
  assert.equal(costPattern.test(bgmSubmitText), false, `the video-bgm submit label carries no price (got "${bgmSubmitText.trim()}")`)
  canvasDocument.nodes = canvasDocument.nodes.filter(entry => entry.id !== 'node-p14-clip')
  musicTasks.length = 0
})

/* ----------------------------------------------------------------- the music */

const click = () => new jsdomWindow.MouseEvent('click', { bubbles: true, cancelable: true })

const musicPanel = () => {
  const panel = view.querySelector('[data-music-workspace]')
  assert.ok(panel !== null, 'the music workspace is mounted')
  return panel
}

/** A button whose trimmed label is exactly `text`. */
const buttonWithText = (scope, text) => [...scope.querySelectorAll('button')]
  .find(entry => (entry.textContent ?? '').trim() === text)

/** Select one music entry by its title through the shared history rail. */
const selectMusicEntry = async (title) => {
  const rail = view.querySelector('[data-dsh-imagegen-history]')
  assert.ok(rail !== null, 'the shared history rail is rendered')
  const row = [...rail.querySelectorAll('[data-music-row]')].find(entry => (entry.textContent ?? '').includes(title))
  assert.ok(row !== undefined, `the shared history offers 「${title}」`)
  row.querySelector('[data-dsh-imagegen-history-main]').dispatchEvent(click())
  await tick(120)
  const titleNow = () => view.querySelector('[data-music-workspace] [class*="_stageTitle"]')?.textContent ?? ''
  assert.ok(await waitUntil(() => titleNow().includes(title), 2500), `selecting 「${title}」 switches the music stage`)
}

/** Click a labeled item inside the selected entry's 「…」 menu. */
const clickInMoreMenu = async (text) => {
  const more = musicPanel().querySelector('[data-music-more]')
  assert.ok(more !== null, 'the hero offers the more menu')
  more.dispatchEvent(click())
  await tick(60)
  const menu = musicPanel().querySelector('[role="menu"]')
  assert.ok(menu !== null, 'the more menu opens')
  const item = [...menu.querySelectorAll('[role="menuitem"]')].find(entry => (entry.textContent ?? '').includes(text))
  assert.ok(item !== undefined, `the more menu offers 「${text}」`)
  item.dispatchEvent(click())
  await tick(80)
}

/** Type into the prompt so the submit enables. */
const fillMusicPrompt = async (value) => {
  const area = musicPanel().querySelector('#music-prompt')
  assert.ok(area !== null, 'the prompt box is rendered')
  const setValue = Object.getOwnPropertyDescriptor(jsdomWindow.HTMLTextAreaElement.prototype, 'value').set
  setValue.call(area, value)
  area.dispatchEvent(new jsdomWindow.Event('input', { bubbles: true }))
  await tick(60)
}

const submitMusic = async () => {
  const before = musicState.submits.length
  const submit = musicPanel().querySelector('button[class*="_submit"]')
  assert.ok(submit !== null, 'the music submit is rendered')
  assert.equal(submit.disabled, false, 'the submit enables once a prompt exists')
  submit.dispatchEvent(click())
  const sent = await waitUntil(() => musicState.submits.length > before)
  assert.ok(sent, 'the panel submitted the request')
  return musicState.submits.at(-1)
}

await check('M1 「放到画布」 imports once, then the workbench shows a playable audio node', async () => {
  await openWorkspace('音乐')
  await waitForSelector(view, '[data-music-workspace]')
  await selectMusicEntry('晚风')
  const add = [...musicPanel().querySelectorAll('button')].find(entry => entry.getAttribute('aria-label') === '放到画布')
  assert.ok(add !== undefined, 'the hero offers the 「放到画布」 icon button')
  add.dispatchEvent(click())
  const imported = await waitUntil(() => requestPaths.filter(path => path.endsWith('/music/canvas-import')).length > 0)
  assert.ok(imported, 'the host was asked to copy the audio')
  await tick(250)
  assert.equal(musicState.imports.length, 1, 'one click imports exactly once')
  assert.equal(musicState.imports[0].entryId, 'entry-plain', 'the selected entry is the one imported')
  await waitForSelector(view, '[data-canvas-workspace]')
  // The canvas autosaves after the node lands; wait for that write, not the mount.
  const wroteFile = await waitUntil(() => (canvasSaves.at(-1)?.nodes ?? []).some(entry => entry.type === 'file'))
  assert.ok(wroteFile, `the canvas saved a file node (saves: ${canvasSaves.length})`)
  const saved = canvasSaves.at(-1)
  const node = saved?.nodes.find(entry => entry.type === 'file')
  assert.ok(node !== undefined, 'the canvas received a file node')
  assert.equal(node.metadata.asset.assetId, 'audio-1')
  assert.equal(node.metadata.asset.kind, 'file', 'audio lands as a file asset, not an image')
})

await check('M2 改谱 and 改编 both carry the entry they continued from', async () => {
  await openWorkspace('音乐')
  await waitForSelector(view, '[data-music-workspace]')
  await selectMusicEntry('晚风')

  await clickInMoreMenu('改谱')
  // 改谱 preloads the score and the prompt, so it is submittable as-is.
  const scoreSent = await submitMusic()
  assert.equal(scoreSent.play, 'score')
  assert.equal(scoreSent.sourceEntryId, 'entry-plain', '改谱 chains to the entry it loaded')
  assert.equal(scoreSent.vocalLanguage, 'ja', '改谱重唱保留原作品的演唱语言')

  await openWorkspace('音乐')
  await selectMusicEntry('晚风')
  await clickInMoreMenu('改编它')
  await waitUntil(() => musicPanel().querySelector('#music-reference') !== null)
  await tick(120)
  const coverSent = await submitMusic()
  assert.equal(coverSent.play, 'cover')
  assert.equal(coverSent.sourceEntryId, 'entry-plain', '改编 chains to the same entry')
})

await check('M3 a scored entry mixes twice: a failure keeps the buttons, success returns to its canvas', async () => {
  await openWorkspace('音乐')
  await waitForSelector(view, '[data-music-workspace]')
  await selectMusicEntry('镜头一配乐')
  await waitForSelector(view, '[data-music-mix]')
  assert.ok(buttonWithText(musicPanel(), '保留原声合成') !== undefined, 'mix is offered')
  assert.ok(buttonWithText(musicPanel(), '替换原声合成') !== undefined, 'replace is offered')

  musicState.mixError = { code: 'bgm-encode-failed', message: 'ffmpeg 退出码 1：No such filter' }
  buttonWithText(musicPanel(), '保留原声合成').dispatchEvent(click())
  const failed = await waitUntil(() => (musicPanel().textContent ?? '').includes('配乐已生成，合成失败'))
  assert.ok(failed, 'a failed mix says the score is already generated')
  assert.ok((musicPanel().textContent ?? '').includes('ffmpeg 退出码 1'), 'the failing step is named')

  musicState.mixError = null
  const retry = buttonWithText(musicPanel(), '替换原声合成')
  assert.ok(retry !== undefined && retry.disabled === false, 'the buttons stay usable after a failure')
  retry.dispatchEvent(click())
  await waitUntil(() => musicState.mixes.length > 0)
  await tick(300)

  assert.deepEqual(musicState.mixAttempts.map(entry => entry.mode), ['mix', 'replace'], 'one attempt per click, one mode each')
  assert.equal(musicState.mixAttempts[0].musicEntryId, 'entry-scored')
  assert.equal('videoUrl' in musicState.mixAttempts[0], false, 'the client never names the clip')
  // Success puts the new clip back on the canvas the score was written for.
  await waitForSelector(view, '[data-canvas-workspace]')
  const sawClip = await waitUntil(() => (canvasSaves.at(-1)?.nodes ?? [])
    .some(entry => entry.type === 'video' && (entry.metadata?.video?.url ?? '').includes('clip-scored')))
  assert.ok(sawClip, `the canvas saved the scored clip (saves: ${canvasSaves.length})`)
  const importedClip = canvasSaves.at(-1)?.nodes.find(entry => entry.type === 'video' && (entry.metadata?.video?.url ?? '').includes('clip-scored'))
  assert.ok(importedClip !== undefined, 'the scored clip became a video node on the canvas')
})

await check('M4 a clip node starts video-bgm: no lyric editor, and the submit carries the clip', async () => {
  canvasDocument.nodes = [
    ...canvasDocument.nodes.filter(entry => entry.type !== 'video'),
    {
      id: 'node-clip', type: 'video', title: '镜头一', x: 0, y: 400, width: 240, height: 160,
      metadata: { status: 'success', video: { url: '/api/dsh-imagegen/video/file/clip-one-0.mp4', mime: 'video/mp4', duration: 10 } },
    },
  ]
  canvasDocument.connections = []
  await remountCanvas()
  await waitForSelector(view, '[data-node-id="node-clip"]')
  const node = view.querySelector('[data-node-id="node-clip"]')
  const bgm = [...node.querySelectorAll('button')]
    .find(entry => (entry.getAttribute('aria-label') ?? entry.getAttribute('title') ?? '') === '配乐')
  assert.ok(bgm !== undefined, 'the clip hover toolbar offers 「配乐」')
  bgm.dispatchEvent(click())

  await waitForSelector(view, '[data-music-workspace]')
  await waitForSelector(view, '[data-video-bgm-source]')
  const text = musicPanel().textContent ?? ''
  assert.ok(text.includes('给视频配乐'), 'the form is the video-bgm one, not 写歌')
  assert.equal(view.querySelector('#music-lyrics'), null, 'video-bgm offers no lyric editor')
  assert.equal(view.querySelector('#music-abc'), null, 'video-bgm offers no score editor')
  assert.ok(text.includes('镜头一'), 'the source clip is named')
  assert.ok(text.includes('10 秒'), 'the recorded clip length is shown')

  musicState.submitError = { code: 'video-too-long', message: '视频 301.4 秒，超过 300 秒上限：请先剪出一段再来配乐' }
  await fillMusicPrompt('温暖的弦乐铺底，中速')
  submitMusic().catch(() => {})
  const refused = await waitUntil(() => (musicPanel().textContent ?? '').includes('超过 300 秒'))
  assert.ok(refused, 'a refused video score names the reason')
  musicState.submitError = null
  musicState.submits.length = 0

  const sent = await submitMusic()
  assert.equal(sent.play, 'video-bgm', 'the submit is a video score')
  assert.equal(sent.targetVideo.url, '/api/dsh-imagegen/video/file/clip-one-0.mp4')
  assert.equal(sent.targetVideo.canvasId, 'canvas-one', 'the canvas lineage travels with the request')
  assert.equal('lyrics' in sent, false, 'no lyrics are sent for a video score')
})

await check('M5 the music workbench still exposes no model picker or model name', async () => {
  await openWorkspace('音乐')
  await waitForSelector(view, '[data-music-workspace]')
  const panel = musicPanel()
  const songMode = [...panel.querySelectorAll('nav button')].find(button => (button.textContent ?? '').includes('写歌'))
  assert.ok(songMode !== undefined, 'the music rail offers 写歌')
  songMode.dispatchEvent(click())
  await tick(100)
  const selects = [...panel.querySelectorAll('select')]
  assert.equal(selects.length, 1, 'the only dropdown is the vocal-language control')
  assert.ok((selects[0]?.textContent ?? '').includes('日本語'), 'the vocal-language dropdown offers Japanese')
  assert.equal(/music2|ace-step|minimax-music3|ace-music-flash/i.test(panel.textContent ?? ''), false, 'no engine name reaches the user')
})

await check('M8 the fast-song tier is selectable and submits the flash route without exposing the engine name', async () => {
  await openWorkspace('音乐')
  await waitForSelector(view, '[data-music-workspace]')
  const panel = musicPanel()
  const songMode = [...panel.querySelectorAll('nav button')].find(button => (button.textContent ?? '').includes('写歌'))
  assert.ok(songMode !== undefined, 'the music rail offers 写歌')
  songMode.dispatchEvent(click())
  await tick(80)
  const flashCard = panel.querySelector('[data-tier="flash"]')
  assert.ok(flashCard !== null, 'the fast-song tier card is rendered')
  assert.ok((flashCard.textContent ?? '').includes('快成曲'), 'the tier has a user-facing name')
  flashCard.dispatchEvent(click())
  await tick(80)
  assert.equal(panel.querySelector('[data-tier="flash"]')?.getAttribute('data-active'), 'true', 'selecting the fast-song tier marks it active')
  assert.equal(panel.querySelector('input[placeholder="120"]')?.disabled, true, 'fast-song disables BPM control like another hint-only tier')
  assert.equal(/ace-music-flash/i.test(panel.textContent ?? ''), false, 'the engine name stays hidden in the UI')

  await fillMusicPrompt('轻快的夏日民谣')
  const lyricsArea = panel.querySelector('#music-lyrics')
  const setValue = Object.getOwnPropertyDescriptor(jsdomWindow.HTMLTextAreaElement.prototype, 'value').set
  setValue.call(lyricsArea, '[Verse]\n快成曲测试歌词')
  lyricsArea.dispatchEvent(new jsdomWindow.Event('input', { bubbles: true }))
  await tick(60)
  musicState.submits.length = 0
  const sent = await submitMusic()
  assert.equal(sent.play, 'song')
  assert.equal(sent.tier, 'flash')
  assert.equal(sent.prompt, '轻快的夏日民谣')
  assert.equal(sent.lyrics, '[Verse]\n快成曲测试歌词')
})

await check('M6 a clip node takes the picture\u2019s own ratio, once, and never overrides a manual size', async () => {
  // The default box every clip node is created at (see clipNodeSize(16, 9, …)).
  const DEFAULT_BOX = { width: 240, height: 135 }
  canvasDocument.nodes = [
    {
      id: 'node-portrait', type: 'video', title: '手机竖屏', x: 100, y: 100,
      width: DEFAULT_BOX.width, height: DEFAULT_BOX.height,
      metadata: { status: 'success', video: { url: '/api/dsh-imagegen/video/file/portrait-0.mp4', mime: 'video/mp4', duration: 4 } },
    },
    {
      id: 'node-resized', type: 'video', title: '手动拖过', x: 600, y: 100,
      width: 400, height: 300,
      metadata: { status: 'success', video: { url: '/api/dsh-imagegen/video/file/resized-0.mp4', mime: 'video/mp4', duration: 4 } },
    },
  ]
  canvasDocument.connections = []
  await remountCanvas()
  await waitForSelector(view, '[data-node-id="node-portrait"] video')

  // jsdom decodes no media: hand the element the size a browser would report.
  const announce = (nodeId, width, height) => {
    const element = view.querySelector(`[data-node-id="${nodeId}"] video`)
    Object.defineProperty(element, 'videoWidth', { configurable: true, value: width })
    Object.defineProperty(element, 'videoHeight', { configurable: true, value: height })
    element.dispatchEvent(new jsdomWindow.Event('loadedmetadata', { bubbles: false }))
  }
  announce('node-portrait', 360, 640)
  announce('node-resized', 360, 640)

  const fitted = await waitUntil(() => {
    const node = (canvasSaves.at(-1)?.nodes ?? []).find(entry => entry.id === 'node-portrait')
    return node !== undefined && node.height > node.width
  })
  assert.ok(fitted, 'the portrait clip becomes a portrait node')
  const saved = canvasSaves.at(-1).nodes
  const portrait = saved.find(entry => entry.id === 'node-portrait')
  assert.equal(portrait.width, 135, `9:16 keeps the ratio (${portrait.width}x${portrait.height})`)
  assert.equal(portrait.height, 240)
  // Centre preserved: 100+ (240-135)/2 = 152.5 -> 153, 100+ (135-240)/2 = 47.5 -> 48.
  assert.equal(portrait.x, 153)
  assert.equal(portrait.y, 48)
  const manual = saved.find(entry => entry.id === 'node-resized')
  assert.equal(manual.width, 400, 'a size the user dragged is not touched')
  assert.equal(manual.height, 300)
})

await check('M7 a scored clip whose canvas is gone is reported, not dropped onto another canvas', async () => {
  const missingCanvas = 'canvas-this-one-was-deleted'
  musicState.entries[0] = { ...musicState.entries[0], targetVideo: { ...musicState.entries[0].targetVideo, canvasId: missingCanvas } }
  musicState.mixVideoUrl = '/api/dsh-imagegen/video/file/clip-orphan-0.mp4'
  await openWorkspace('音乐')
  await waitForSelector(view, '[data-music-workspace]')
  await selectMusicEntry('镜头一配乐')
  await waitForSelector(view, '[data-music-mix]')
  musicState.mixes.length = 0
  buttonWithText(musicPanel(), '保留原声合成').dispatchEvent(click())
  await waitUntil(() => musicState.mixes.length > 0)
  await waitForSelector(view, '[data-canvas-workspace]')
  const told = await waitUntil(() => (canvasWorkspace().textContent ?? '').includes('那张画布已不存在'))
  assert.ok(told, 'the user is told the original canvas is gone')
  await tick(200)
  const dropped = (canvasSaves.at(-1)?.nodes ?? []).some(entry => (entry.metadata?.video?.url ?? '').includes('clip-orphan'))
  assert.equal(dropped, false, 'the clip is NOT dropped onto whichever canvas is open')
  // Put the fixture back for anything that runs after this check.
  musicState.entries[0] = { ...musicState.entries[0], targetVideo: { ...musicState.entries[0].targetVideo, canvasId: 'canvas-one' } }
  musicState.mixVideoUrl = '/api/dsh-imagegen/video/file/clip-scored-0.mp4'
})

await check('U1 one history rail serves voice and music, and mode switches keep the selected work', async () => {
  await openWorkspace('音乐')
  await waitForSelector(view, '[data-music-workspace]')
  const railInMusic = view.querySelector('[data-dsh-imagegen-history]')
  assert.ok(railInMusic !== null, 'the shared history is visible beside music')
  assert.ok(railInMusic.querySelector('[data-voice-row]') !== null, 'the music workspace sees voice entries')

  await openWorkspace('语音')
  await waitForSelector(view, '[data-voice-workspace]')
  const rail = view.querySelector('[data-dsh-imagegen-history]')
  assert.ok(rail !== null, 'the shared history is visible beside voice')
  assert.ok(rail.querySelector('[data-music-row]') !== null, 'the voice workspace sees music entries')
  assert.equal(rail.querySelectorAll('[data-voice-row]').length, 2)
  const voiceStageTitle = () => view.querySelector('[data-voice-workspace] [class*="_resultTitle"]')?.textContent ?? ''
  assert.ok(await waitUntil(() => voiceStageTitle().includes('晚风旁白'), 2500), 'the newest voice work opens on the result stage')

  const second = [...rail.querySelectorAll('[data-voice-row]')].find(row => (row.textContent ?? '').includes('清晨播报'))
  assert.ok(second !== undefined)
  second.querySelector('[data-dsh-imagegen-history-main]').dispatchEvent(click())
  assert.ok(await waitUntil(() => voiceStageTitle().includes('清晨播报'), 2500), 'a voice history row selects its detail in the stage')

  const design = [...view.querySelectorAll('[data-voice-workspace] [class*="_modeButton"]')].find(button => (button.textContent ?? '').includes('声音设计'))
  assert.ok(design !== undefined)
  design.dispatchEvent(click())
  await tick(80)
  assert.ok(voiceStageTitle().includes('清晨播报'), 'switching the voice mode keeps the selected work visible')

  const toDelete = [...rail.querySelectorAll('[data-voice-row]')].find(row => (row.textContent ?? '').includes('清晨播报'))
  toDelete.querySelector('button[data-danger]').dispatchEvent(click())
  assert.ok(await waitUntil(() => speechState.removeCalls === 1 && rail.querySelectorAll('[data-voice-row]').length === 1, 2500), 'deleting from the shared rail updates the rail')
  assert.ok(await waitUntil(() => voiceStageTitle().includes('晚风旁白'), 2500), 'the voice stage falls back after its selected row is deleted')
})

await check('U2 the clone reference can come from history or a dropped history row, not just a file dialog', async () => {
  await openWorkspace('语音')
  await waitForSelector(view, '[data-voice-workspace]')
  const clone = [...view.querySelectorAll('[data-voice-workspace] button')].find(button => (button.textContent ?? '').includes('声音克隆'))
  assert.ok(clone !== undefined)
  clone.dispatchEvent(click())
  await waitForSelector(view, '[data-voice-workspace] [data-media-slot]')
  const slot = () => view.querySelector('[data-voice-workspace] [data-media-slot]')
  assert.equal(slot().querySelectorAll('input[type="file"]').length, 1, 'a local file remains a fallback, not the primary input')
  assert.ok(slot().querySelector('[data-media-history-open]') !== null, 'the slot offers history')
  assert.ok((slot().querySelector('[data-media-record]')?.textContent ?? '').includes('麦克风录音'), 'the slot offers microphone recording')

  slot().querySelector('[data-media-history-open]').dispatchEvent(click())
  await waitForSelector(jsdomDocument.body, '[data-media-picker]')
  const picker = jsdomDocument.querySelector('[data-media-picker]')
  assert.ok(picker.querySelectorAll('[data-media-item]').length >= 3, 'the picker lists voice candidates and music')
  const quoted = [...picker.querySelectorAll('[data-media-item]')].find(item => (item.textContent ?? '').includes('晚风旁白') && (item.textContent ?? '').includes('候选 1'))
  assert.ok(quoted !== undefined, 'the voice entry appears with its candidate')
  quoted.querySelector('[data-media-item-main]').dispatchEvent(click())
  const slotReady = () => slot().querySelector('[data-ready="true"]') !== null
  assert.ok(await waitUntil(() => jsdomDocument.querySelector('[data-media-picker]') === null && slotReady(), 2500), 'picking a history item fills the slot')
  const voiceText = view.querySelector('[data-voice-workspace]').textContent ?? ''
  assert.ok(voiceText.includes('晚风旁白.wav'), 'the picked history clip fills the slot with its name')
  const transcript = [...view.querySelectorAll('[data-voice-workspace] textarea')].find(area => area.value === '今晚的风很轻。')
  assert.ok(transcript !== undefined, 'a speech history pick brings its exact transcript along')

  slot().querySelector('[data-media-remove]').dispatchEvent(click())
  await waitUntil(() => !slotReady())
  const drop = new jsdomWindow.Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(drop, 'dataTransfer', {
    value: {
      files: [],
      getData: type => type === 'application/x-dsh-imagegen-media' ? JSON.stringify({ kind: 'music', id: 'entry-plain' }) : '',
      types: ['application/x-dsh-imagegen-media'],
    },
  })
  slot().querySelector('[data-media-dropzone]').dispatchEvent(drop)
  assert.ok(await waitUntil(() => slotReady(), 2500), 'dropping a music history row fills the slot')
  assert.ok((slot().textContent ?? '').includes('晚风.mp3'), 'the dropped music row becomes the reference audio')
  const staleTranscript = [...view.querySelectorAll('[data-voice-workspace] textarea')].some(area => area.value === '今晚的风很轻。')
  assert.equal(staleTranscript, false, 'a music reference never leaves the previous clip\u2019s transcript behind')
})

await check('U3 microphone recording fills the clone reference with a real mono WAV', async () => {
  const state = { processor: null, sampleRate: 24000, stopped: 0 }
  class FakeAudioContext {
    constructor () { this.sampleRate = state.sampleRate; this.destination = {} }
    createMediaStreamSource () { return { connect () {}, disconnect () {} } }
    createScriptProcessor () {
      const processor = { connect () {}, disconnect () {}, onaudioprocess: null }
      state.processor = processor
      return processor
    }
    createGain () { return { gain: { value: 0 }, connect () {}, disconnect () {} } }
    async resume () {}
    async close () {}
  }
  jsdomWindow.AudioContext = FakeAudioContext
  Object.defineProperty(jsdomWindow.navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [{ stop () { state.stopped += 1 } }] }) },
  })

  const slot = () => view.querySelector('[data-voice-workspace] [data-media-slot]')
  const dropzone = () => slot().querySelector('[data-media-dropzone]')
  const record = () => slot().querySelector('[data-media-record]')
  record().dispatchEvent(click())
  assert.ok(await waitUntil(() => dropzone().getAttribute('data-recording') === 'true', 2000), 'clicking record starts the microphone capture')
  assert.ok(state.processor !== null, 'the recorder attached an audio processor')
  const chunk = new Float32Array(state.sampleRate).fill(0.1)
  for (let second = 0; second < 4; second += 1) {
    state.processor.onaudioprocess({ inputBuffer: { getChannelData: () => chunk } })
  }
  record().dispatchEvent(click())
  assert.ok(await waitUntil(() => slot().querySelector('[data-ready="true"]') !== null && dropzone().getAttribute('data-recording') !== 'true', 2500), 'stopping fills the slot')
  const recorded = await waitUntil(() => (slot().textContent ?? '').includes('录音-') && ((slot().querySelector('audio')?.getAttribute('src') ?? '').startsWith('data:audio/wav;base64,')), 2500)
  if (!recorded) console.log('DEBUG U3', JSON.stringify({ text: slot().textContent, src: (slot().querySelector('audio')?.getAttribute('src') ?? '').slice(0, 40), stopped: state.stopped }))
  assert.ok(recorded, 'the encoded recording replaces the slot value')
  assert.equal(state.stopped, 1, 'the microphone track is released after recording')
  assert.ok((slot().textContent ?? '').includes('录音-') && (slot().textContent ?? '').includes('来自历史') === false, 'the slot labels the clip as a recording')
  const audio = slot().querySelector('audio')
  const src = audio?.getAttribute('src') ?? ''
  assert.ok(src.startsWith('data:audio/wav;base64,'), 'the recording is a WAV data URL the host already accepts')
  const wav = Buffer.from(src.slice('data:audio/wav;base64,'.length), 'base64')
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF')
  assert.equal(wav.readUInt16LE(22), 1, 'mono')
  assert.equal(wav.readUInt16LE(34), 16, '16-bit PCM')
  assert.equal(wav.readUInt32LE(24), 24000, 'keeps the capture sample rate')
  assert.ok(wav.byteLength > 150000, 'four seconds of samples were encoded')
})

await check('U4 the shared history stays visible on the canvas and a voice row drops in as an audio node', async () => {
  await openWorkspace('画布')
  await waitForSelector(view, '[data-canvas-workspace]')
  const rail = view.querySelector('[data-dsh-imagegen-history]')
  assert.ok(rail !== null, 'the shared history is visible beside the canvas')
  assert.ok(rail.querySelector('[data-music-row]') !== null, 'music rows stay reachable on the canvas')
  const drop = new jsdomWindow.MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 60, clientY: 80 })
  Object.defineProperty(drop, 'dataTransfer', {
    value: {
      files: [],
      types: ['application/x-dsh-imagegen-media'],
      getData: type => type === 'application/x-dsh-imagegen-media' ? JSON.stringify({ kind: 'voice', id: 'voice-one', candidate: 1 }) : '',
    },
  })
  canvasWorkspace().querySelector('[class*="_viewport"]').dispatchEvent(drop)
  assert.ok(await waitUntil(() => speechState.imports.length === 1, 2500), 'dropping the voice row asks the host to copy its audio')
  assert.equal(speechState.imports[0].takeId, 'voice-one:1')
  assert.ok(await waitUntil(() => (canvasSaves.at(-1)?.nodes ?? []).some(node => node.metadata?.asset?.assetId === 'voice-audio-1'), 3000), 'the copied audio lands on the canvas as a file node')
})

await check('U5 a take can pick music from history and becomes a new music-backed work', async () => {
  await openWorkspace('语音')
  await waitForSelector(view, '[data-voice-workspace]')
  const voiceStageTitle = () => view.querySelector('[data-voice-workspace] [class*="_resultTitle"]')?.textContent ?? ''
  assert.ok(await waitUntil(() => voiceStageTitle().includes('晚风旁白'), 2500))
  const addMusic = [...view.querySelectorAll('[data-voice-workspace] button')].find(button => (button.textContent ?? '').trim() === '配乐')
  assert.ok(addMusic !== undefined, 'the take offers an add-music action')
  addMusic.dispatchEvent(click())
  await waitForSelector(view, '[data-voice-workspace] [data-voice-bgm]')
  const bar = view.querySelector('[data-voice-workspace] [data-voice-bgm]')
  const select = bar.querySelector('select')
  assert.ok(select !== null, 'the bar lists music history')
  select.value = 'entry-plain'
  select.dispatchEvent(new jsdomWindow.Event('change', { bubbles: true }))
  await tick(80)
  const submit = [...bar.querySelectorAll('button')].find(button => (button.textContent ?? '').includes('生成带配乐成品'))
  assert.ok(submit !== undefined && submit.disabled === false)
  submit.dispatchEvent(click())
  assert.ok(await waitUntil(() => speechState.mixes.length === 1, 2500), 'submitting asks the host to mix')
  assert.deepEqual(speechState.mixes[0], { takeId: 'voice-one:1', musicEntryId: 'entry-plain', musicVolume: 0.25 })
  assert.ok(await waitUntil(() => voiceStageTitle().includes('晚风旁白 · 配乐'), 2500), 'the new music-backed work opens on the stage')
  assert.ok(await waitUntil(() => [...view.querySelectorAll('[data-dsh-imagegen-history] [data-voice-row]')].some(row => (row.textContent ?? '').includes('晚风旁白 · 配乐')), 2500), 'the new work appears in the shared history')
})

await check('U6 dragging an audio node onto a video node offers keep/replace and produces a new clip', async () => {
  canvasDocument.nodes = [
    {
      id: 'mix-video-node', type: 'video', title: '待配音视频', x: 100, y: 100, width: 240, height: 135,
      metadata: { status: 'success', video: { url: '/api/dsh-imagegen/video/file/mix-target-0.mp4', mime: 'video/mp4', duration: 5 } },
    },
    {
      id: 'mix-audio-node', type: 'file', title: '配音素材', x: 500, y: 100, width: 180, height: 120,
      metadata: {
        status: 'success', fileKind: 'audio',
        asset: {
          assetId: 'mix-audio-asset', url: '/api/dsh-imagegen/canvas/asset/mix-audio-asset', mime: 'audio/wav', bytes: 2048,
          width: 0, height: 0, kind: 'file', name: '配音素材.wav', origin: 'upload',
        },
      },
    },
  ]
  canvasDocument.connections = []
  await remountCanvas()
  await waitForSelector(view, '[data-canvas-workspace] [data-node-id="mix-video-node"]')
  const audioNode = view.querySelector('[data-canvas-workspace] [data-node-id="mix-audio-node"]')
  const handle = audioNode.querySelector('[data-audio-drag]')
  assert.ok(handle !== null, 'an audio file node exposes its drag affordance')
  const store = {}
  const dataTransfer = {
    files: [], types: ['application/x-dsh-imagegen-media'], effectAllowed: '',
    setData: (type, value) => { store[type] = value },
    getData: type => store[type] ?? '',
  }
  const start = new jsdomWindow.Event('dragstart', { bubbles: true, cancelable: true })
  Object.defineProperty(start, 'dataTransfer', { value: dataTransfer })
  handle.dispatchEvent(start)
  const payload = JSON.parse(store['application/x-dsh-imagegen-media'] ?? '{}')
  assert.equal(payload.kind, 'audio-node')
  assert.equal(payload.assetId, 'mix-audio-asset')

  const drop = new jsdomWindow.MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 80, clientY: 90 })
  Object.defineProperty(drop, 'dataTransfer', { value: dataTransfer })
  view.querySelector('[data-canvas-workspace] [data-node-id="mix-video-node"]').dispatchEvent(drop)
  await waitForSelector(view, '[data-canvas-audio-mix]')
  const prompt = view.querySelector('[data-canvas-audio-mix]')
  assert.equal(prompt.querySelectorAll('button').length, 3, 'the prompt offers mix, replace and cancel')
  prompt.querySelector('[data-mix-mode="replace"]').dispatchEvent(click())
  assert.ok(await waitUntil(() => voiceMixVideoCalls.length === 1, 2500), 'choosing replace calls the local mix')
  const call = voiceMixVideoCalls[0]
  assert.equal(call.audioAssetId, 'mix-audio-asset')
  assert.equal(call.mode, 'replace')
  assert.equal(call.video.url, '/api/dsh-imagegen/video/file/mix-target-0.mp4')
  assert.equal(call.video.mime, 'video/mp4')
  assert.equal(call.video.canvasId, 'canvas-one')
  assert.ok(await waitUntil(() => view.querySelector('[data-canvas-audio-mix]') === null, 2000), 'the prompt closes after choosing')
  assert.ok(await waitUntil(() => [...view.querySelectorAll('[data-canvas-workspace] [data-node-id]')].some(element => (element.textContent ?? '').includes('配音合成')), 2500), 'the mixed result appears as a new node')
  assert.ok(await waitUntil(() => (canvasSaves.at(-1)?.nodes ?? []).some(node => node.type === 'video' && String(node.metadata?.video?.url ?? '').includes('mix-result-0')), 3000), 'the mixed clip is saved to the canvas')
  assert.ok((canvasSaves.at(-1)?.nodes ?? []).some(node => node.id === 'mix-video-node'), 'the source video is not overwritten')
})

await check('U7 exact design expands a brief into editable layout JSON and submits Design 2', async () => {
  await openWorkspace('普通生图')
  // Earlier checks leave the board on a video history entry; start a fresh
  // creation so the image result surface is the one on screen.
  const newCreation = view.querySelector('[data-history-new]')
  assert.ok(newCreation !== null, 'the studio offers a fresh-creation action')
  newCreation.dispatchEvent(click())
  await tick(80)
  const exactTab = view.querySelector('#dsh-imagegen-mode-exact')
  assert.ok(exactTab !== null, 'the studio exposes the exact-design mode tab')
  exactTab.dispatchEvent(click())
  await waitForSelector(view, '[data-exact-workspace]')

  const square = [...view.querySelectorAll('button')].find(button => (button.textContent ?? '').includes('1:1 方图'))
  assert.ok(square !== undefined, 'the size pills remain available in exact mode')
  square.dispatchEvent(click())
  await tick(60)

  const setTextarea = Object.getOwnPropertyDescriptor(jsdomWindow.HTMLTextAreaElement.prototype, 'value').set
  const brief = view.querySelector('[data-exact-brief]')
  assert.ok(brief !== null, 'the exact workspace has a brief field')
  setTextarea.call(brief, '方形发布会海报，米白底，黑色大标题“精确生图”')
  brief.dispatchEvent(new jsdomWindow.Event('input', { bubbles: true }))
  await tick(60)

  const enhance = view.querySelector('[data-exact-enhance]')
  assert.ok(enhance !== null, 'the exact workspace has the layout prompt-enhance button')
  enhance.dispatchEvent(click())
  assert.ok(await waitUntil(() => designEnhanceCalls.length === 1, 2500), 'enhancement reaches the host chat seam')
  assert.equal(designEnhanceCalls[0].mode, 'design')
  assert.equal(designEnhanceCalls[0].aspectRatio, '1:1')
  assert.ok((designEnhanceCalls[0].prompt ?? '').includes('精确生图'))

  const layout = view.querySelector('[data-exact-layout]')
  assert.ok(layout !== null, 'the enhanced layout JSON is editable')
  assert.ok(await waitUntil(() => (layout.value ?? '').includes('"canvas_settings"'), 2500), 'the fetched JSON fills the editor')
  assert.ok((layout.value ?? '').includes('"layers"'))

  const submit = view.querySelector('[class*="generateButton"]')
  assert.ok(submit !== null, 'the exact workspace has a generate button')
  assert.equal(submit.disabled, false, 'a valid layout JSON enables generation')
  submit.dispatchEvent(click())
  assert.ok(await waitUntil(() => imageStudioSubmits.length === 1, 2500), 'exact design submits through the image task queue')
  const request = imageStudioSubmits[0]
  assert.equal(request.workflow, 'design')
  assert.equal(request.mode, 'text')
  assert.equal(request.model, 'Design 2')
  assert.ok(String(request.prompt).startsWith('{'), 'the JSON layout is the image prompt')
  assert.ok(String(request.prompt).includes('"canvas_settings"'))
  assert.equal(request.size, '1:1')
  assert.ok(await waitUntil(() => imageStudioTasks[0]?.served === true, 3500), 'the exact result is hydrated before the next submission')
  await tick(120)
})

await check('U8 image layers takes one reference, a layer count and renders the labelled RGBA layers', async () => {
  const layersTab = view.querySelector('#dsh-imagegen-mode-layers')
  assert.ok(layersTab !== null, 'the studio exposes the image-layers mode tab')
  layersTab.dispatchEvent(click())
  await waitForSelector(view, '[data-layer-settings]')

  const fileInput = view.querySelector('[data-edit-references] input[type="file"]')
  assert.ok(fileInput !== null, 'the layers workspace exposes its reference uploader')
  const file = new jsdomWindow.File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'poster.png', { type: 'image/png' })
  Object.defineProperty(fileInput, 'files', { value: [file], configurable: true })
  fileInput.dispatchEvent(new jsdomWindow.Event('change', { bubbles: true }))
  assert.ok(await waitUntil(() => view.querySelector('[data-edit-reference]') !== null, 2500), 'the reference image is read for the layer request')

  const setInput = Object.getOwnPropertyDescriptor(jsdomWindow.HTMLInputElement.prototype, 'value').set
  const countInput = view.querySelector('[data-layer-count]')
  assert.ok(countInput !== null, 'the layers workspace exposes the layer-count field')
  setInput.call(countInput, '3')
  countInput.dispatchEvent(new jsdomWindow.Event('input', { bubbles: true }))
  await tick(60)

  // The prompt is optional for decomposition; clear any prose carried over from
  // the exact brief so the host receives its neutral layers-only default.
  const promptArea = view.querySelector('textarea')
  assert.ok(promptArea !== null, 'the ordinary prompt field is reused for an optional overall description')
  const setTextarea = Object.getOwnPropertyDescriptor(jsdomWindow.HTMLTextAreaElement.prototype, 'value').set
  setTextarea.call(promptArea, '')
  promptArea.dispatchEvent(new jsdomWindow.Event('input', { bubbles: true }))

  const submit = view.querySelector('[class*="generateButton"]')
  assert.ok(submit !== null, 'the layers workspace has a generate button')
  assert.equal(submit.disabled, false)
  submit.dispatchEvent(click())
  assert.ok(await waitUntil(() => imageStudioSubmits.length === 2, 2500), 'layers submits through the image task queue')
  const request = imageStudioSubmits[1]
  assert.equal(request.workflow, 'layers')
  assert.equal(request.mode, 'edit')
  assert.equal(request.model, 'Design Layer 2 · 图片分层')
  assert.equal(request.layers, 3)
  assert.equal(request.n, 1)
  assert.ok(String(request.image).startsWith('data:image/png;base64,'))
  assert.equal(request.prompt, '完整保留输入图像的内容、构图与细节。')

  assert.ok(await waitUntil(() => view.querySelectorAll('[data-layer-label]').length === 4, 4500), 'the result board shows the composite plus three labelled layers')
  assert.deepEqual(
    [...view.querySelectorAll('[data-layer-label]')].map(node => (node.textContent ?? '').trim()),
    ['合成图', '图层 1', '图层 2', '图层 3'],
  )
})

await check('U9 video super-resolution stages a local clip and submits RelayVSR in upscale mode', async () => {
  await openWorkspace('视频')
  await waitForSelector(view, '#dsh-video-prompt')

  const upscaleTab = [...view.querySelectorAll('[role="tablist"] button')]
    .find(button => (button.textContent ?? '').trim() === '视频超分')
  assert.ok(upscaleTab !== undefined, 'the video studio exposes the video-upscale mode tab')
  upscaleTab.dispatchEvent(click())
  await waitForSelector(view, '[data-video-upscale-panel]')

  const fileInput = view.querySelector('[data-video-upscale-file]')
  assert.ok(fileInput !== null, 'the upscale mode has a source-video file input')
  const file = new jsdomWindow.File(
    [new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50])],
    'source.mp4',
    { type: 'video/mp4' },
  )
  Object.defineProperty(fileInput, 'files', { value: [file], configurable: true })
  fileInput.dispatchEvent(new jsdomWindow.Event('change', { bubbles: true }))
  assert.ok(await waitUntil(() => view.querySelector('[data-video-upscale-panel] video') !== null, 2500), 'the picked video is staged in the panel')

  const submit = [...view.querySelectorAll('button')].find(button => (button.textContent ?? '').trim() === '开始超分')
  assert.ok(submit !== undefined, 'the upscale submit button is rendered')
  assert.equal(submit.disabled, false, 'a staged video enables the upscale action')
  submit.dispatchEvent(click())
  assert.ok(await waitUntil(() => videoStudioSubmits.length === 1, 2500), 'the upscale request reaches the video task queue')
  const request = videoStudioSubmits[0]
  assert.equal(request.mode, 'upscale')
  assert.equal(request.model, 'relayvsr')
  assert.equal(request.channelId, 'suanli-gateway')
  assert.equal(request.resolution, '2K')
  assert.equal(request.prompt, '视频超分放大，保持源视频内容、时长和音轨不变。')
  assert.ok(String(request.sourceVideo).startsWith('data:video/mp4;base64,'), 'the source is sent as a video data URL')
})

await check('U10 the grouped primary nav returns to the last image playbook and keeps its secondary tabs', async () => {
  // U9 left the studio on 视频; the last image context was 普通生图 → 图片分层.
  const primaryNav = view.querySelector('[role="tablist"][aria-label="创作模式"]')
  assert.ok(primaryNav !== null, 'the primary nav keeps its accessible name')
  assert.deepEqual(
    [...primaryNav.querySelectorAll('button')].map(button => (button.textContent ?? '').trim()),
    ['生图', '视频', '音乐', '语音', '无限画布', '素材库'],
  )
  await openWorkspace('生图')
  assert.ok(view.querySelector('[data-image-play="normal"]') !== null, 'the 生图 shelf shows its secondary playbooks')
  assert.equal(view.querySelector('#dsh-imagegen-mode-layers')?.getAttribute('aria-selected'), 'true', 'returning to 生图 restores the last mode')

  const ecommerce = view.querySelector('[data-image-play="ecommerce"]')
  assert.ok(ecommerce !== null)
  ecommerce.dispatchEvent(click())
  await tick(120)
  assert.equal(view.querySelector('[data-image-play="ecommerce"]')?.getAttribute('aria-selected'), 'true')
  await openWorkspace('视频')
  await openWorkspace('生图')
  assert.equal(view.querySelector('[data-image-play="ecommerce"]')?.getAttribute('aria-selected'), 'true', 'the last image playbook survives a modality switch')
})

await check('U11 an image-history row drags into 参考图片 and respects the selected model cap', async () => {
  await openWorkspace('普通生图')
  const editTab = view.querySelector('#dsh-imagegen-mode-edit')
  assert.ok(editTab !== null, 'the studio offers 图生图 mode')
  editTab.dispatchEvent(click())
  await waitForSelector(view, '[data-edit-references]')

  const referenceSection = () => view.querySelector('[data-edit-references]')
  const references = () => [...referenceSection().querySelectorAll('[data-edit-reference]')]
  const initialCount = references().length
  assert.ok(initialCount >= 1, 'the earlier layers upload still gives a reference to compare against')

  const row = [...view.querySelectorAll('[data-dsh-imagegen-history] [data-kind="image"]')]
    .find(candidate => (candidate.textContent ?? '').includes('历史里的白瓷杯'))
  assert.ok(row !== undefined, 'the seeded image history row is visible')
  assert.equal(row.getAttribute('draggable'), 'true', 'the image row is draggable while a reference slot is live')
  assert.ok(row.hasAttribute('data-history-image-drag'), 'the row exposes the image-history drag source')

  const store = {}
  const dataTransfer = {
    files: [],
    types: ['application/x-dsh-imagegen-history-image'],
    getData: type => store[type] ?? '',
    setData: (type, value) => { store[type] = value },
  }
  const start = new jsdomWindow.Event('dragstart', { bubbles: true, cancelable: true })
  Object.defineProperty(start, 'dataTransfer', { value: dataTransfer })
  row.dispatchEvent(start)
  const payload = JSON.parse(store['application/x-dsh-imagegen-history-image'] ?? '{}')
  assert.equal(payload.url, '/api/dsh-imagegen/history/image/history-drag.png', 'the drag carries the stored image URL')
  assert.equal(payload.mime, 'image/png')
  assert.ok((payload.name ?? '').startsWith('历史里的白瓷杯'), 'the payload carries a human-readable file name')

  for (const type of ['dragenter', 'dragover']) {
    const drag = new jsdomWindow.Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(drag, 'dataTransfer', { value: dataTransfer })
    referenceSection().dispatchEvent(drag)
  }
  await tick(50)
  assert.equal(referenceSection().getAttribute('data-drag-over'), 'true', 'the reference area lights up while a history image hovers')
  assert.ok((referenceSection().textContent ?? '').includes('历史记录里的图片拖到这里'), 'the reference area explains the drag gesture')

  const drop = new jsdomWindow.Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(drop, 'dataTransfer', { value: dataTransfer })
  referenceSection().dispatchEvent(drop)
  assert.ok(await waitUntil(() => references().length === initialCount + 1, 2500), 'dropping the image adds exactly one reference')
  assert.equal(referenceSection().getAttribute('data-drag-over'), null, 'the drop clears the highlight')
  const added = references().at(-1)
  assert.ok((added.querySelector('img')?.getAttribute('src') ?? '').startsWith('data:image/png;base64,'), 'the fetched history bytes become a regular data-URL reference')
  assert.ok((added.querySelector('img')?.getAttribute('alt') ?? '').includes('历史里的白瓷杯'), 'the added reference keeps the image name')
  assert.ok(requestPaths.includes('/api/dsh-imagegen/history/image/history-drag.png'), 'the drop fetched through the history image route')

  const layersTab = view.querySelector('#dsh-imagegen-mode-layers')
  assert.ok(layersTab !== null, 'the layers mode is available for the cap check')
  layersTab.dispatchEvent(click())
  await waitForSelector(view, '[data-layer-settings]')
  await tick(200)
  assert.ok((view.textContent ?? '').includes('最多支持 1 张参考图'), 'layers now shows its one-reference cap')
  const cappedCount = references().length
  assert.equal(view.querySelector('[data-canvas-error-banner]'), null, 'the cap warning is a notice, not an error banner yet')
  const refusedDrop = new jsdomWindow.Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(refusedDrop, 'dataTransfer', { value: dataTransfer })
  referenceSection().dispatchEvent(refusedDrop)
  assert.ok(await waitUntil(() => view.querySelector('[data-canvas-error-banner]') !== null, 1500), 'an over-cap drop explains the limit')
  const errorBanner = view.querySelector('[data-canvas-error-banner]')
  const errorToggle = errorBanner.querySelector('[data-error-toggle]')
  assert.ok(errorToggle !== null, 'the error offers its detail disclosure')
  errorToggle.dispatchEvent(click())
  await tick(60)
  assert.ok((errorBanner.textContent ?? '').includes('最多添加 1 张参考图'), 'opening the detail reads the actual limit message')
  assert.equal(references().length, cappedCount, 'the over-cap drop adds no reference')

  const editAgain = view.querySelector('#dsh-imagegen-mode-edit')
  assert.ok(editAgain !== null)
  editAgain.dispatchEvent(click())
  await waitForSelector(view, '[data-edit-references]')
  await tick(200)
  const clickedBefore = references().length
  const useReference = view.querySelector('[data-history-use-reference]')
  assert.ok(useReference !== null, 'the history row also offers a click fallback')
  useReference.dispatchEvent(click())
  assert.ok(await waitUntil(() => references().length === clickedBefore + 1, 2500), 'the click fallback adds the same history image')
})

await check('U12 an available dist build shows a persistent upgrade reminder with host-upgrade instructions', async () => {
  assert.equal(view.querySelector('[data-update-available]'), null, 'no reminder is shown while the current build is up to date')
  updateCheckResponse = {
    ok: true,
    update: {
      currentVersion: '1.35.0-suanli.4', latestVersion: '1.35.0-suanli.4.99', updateAvailable: true,
      releaseUrl: 'https://github.com/reputationly/dsh-imagegen-video/commit/1234567', sourceCommit: '1234567', checkedAt: 123,
    },
  }
  jsdomDocument.dispatchEvent(new jsdomWindow.Event('visibilitychange'))
  await waitForSelector(view, '[data-update-available]')
  const badge = view.querySelector('[data-update-available]')
  assert.ok((badge.textContent ?? '').includes('4.99'), 'the reminder names the newer version')
  assert.equal(view.querySelectorAll('[data-update-available]').length, 1, 'the studio shows one upgrade reminder')
  badge.dispatchEvent(click())
  await tick(80)
  const dialog = view.querySelector('[role="dialog"][aria-label="发现新版本"]')
  assert.ok(dialog !== null, 'clicking the reminder opens the update details')
  const text = dialog.textContent ?? ''
  assert.ok(text.includes('4.99') && text.includes('1.35.0-suanli.4'), 'the details state both latest and current versions')
  assert.ok(text.includes('随小助手一起更新'), 'the details explain that the host update carries the plugin')
  assert.equal(
    dialog.querySelector('a')?.getAttribute('href'),
    'https://github.com/reputationly/dsh-imagegen-video/commit/1234567',
    'the details link to the release source',
  )
  const close = dialog.querySelector('button[aria-label="关闭"]')
  assert.ok(close !== null)
  close.dispatchEvent(click())
  await tick(60)
  assert.equal(view.querySelector('[role="dialog"][aria-label="发现新版本"]'), null, 'the details can be dismissed while the badge remains')

  updateCheckResponse = { ok: true, update: { currentVersion: '1.35.0-suanli.4.99', latestVersion: '1.35.0-suanli.4.99', updateAvailable: false, releaseUrl: 'https://github.com/reputationly/dsh-imagegen-video/commits/dist', checkedAt: 124 } }
  jsdomDocument.dispatchEvent(new jsdomWindow.Event('visibilitychange'))
  assert.ok(await waitUntil(() => view.querySelector('[data-update-available]') === null, 1500), 'a later check clears the reminder after the new build is installed')
})

/* ---------------------------------------------------------------- teardown */

for (const cleanup of cleanups.reverse()) await cleanup()
rmSync(process.env.DSH_HOME, { recursive: true, force: true })

const standing = domErrors.filter(error => !/Could not parse CSS/.test(String(error?.message ?? error)))
if (standing.length > 0) {
  for (const error of standing) process.stderr.write(`jsdom error: ${error?.message ?? error}\n`)
  results.push(`FAIL  the rendered panel raised ${standing.length} uncaught error(s)`)
  process.exitCode = 1
}

console.log(results.join('\n'))
console.log(process.exitCode === 1 ? '\nPANEL INTERACTION CHECK FAILED' : '\nPANEL INTERACTION CHECK OK')
process.exit(process.exitCode === 1 ? 1 : 0)
