// Image-studio host logic: deployment model augmentation, exact-layout prompt
// enhancement, and layer decomposition labels/history. No network or key needed.
import assert from 'node:assert/strict'
import { enhanceDesignLayout } from '../src/prompt-enhancer.ts'
import { EXTRA_IMAGE_MODELS, extraImageModelsFor, mergeImageModelOptions } from '../src/image-extra-models.ts'
import { gatewayChannel } from '../src/gateway-catalog.ts'
import { ImageGenerationRuntime } from '../lib/index.js'

let passed = 0
let failed = 0
const check = async (label, fn) => {
  try {
    await fn()
    passed += 1
    console.log(`  ok  ${label}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL  ${label}\n      ${error.message}`)
  }
}

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

await check('the three extra models are scoped to the 蒜狸 MaaS deployment and dedupe against the catalog', () => {
  const maas = 'https://maas.ovaijisuan.com/v1'
  const extras = extraImageModelsFor(maas)
  assert.deepEqual(extras.map(option => option.model), ['design2', 'qwen-image-pro', 'design-layer-2'])
  assert.deepEqual(extraImageModelsFor('https://other.example/v1'), [])
  assert.deepEqual(mergeImageModelOptions([{ model: 'design2', label: 'existing', isDefault: true }], extras).filter(option => option.model === 'design2').length, 1)
})

await check('the gateway channel exposes the extra aliases for host-side request resolution', () => {
  const channel = gatewayChannel({
    entries: [],
    baseURL: 'https://maas.ovaijisuan.com/v1',
    extraImageModels: extraImageModelsFor('https://maas.ovaijisuan.com/v1'),
  })
  assert.deepEqual(channel.models.map(model => model.id), EXTRA_IMAGE_MODELS.map(option => option.model))
  assert.ok(channel.models.some(model => model.alias === 'Design 2' && model.id === 'design2'))
  assert.ok(channel.models.some(model => model.alias.includes('图片分层') && model.id === 'design-layer-2'))
})

await check('design-layout enhancement validates a fenced JSON reply and pins the requested aspect ratio', async () => {
  const calls = []
  const chat = {
    available: () => true,
    label: () => 'chat-test',
    complete: async options => {
      calls.push(options)
      return '```json\n' + JSON.stringify({
        canvas_settings: { aspect_ratio: '1:1', ambient_lighting: 'soft', image_style: 'editorial' },
        layers: [{
          description: 'Headline reading "精确生图"',
          coordinates: 'cx: 0.500, cy: 0.500, w: 0.700, h: 0.200',
          hierarchy_and_relation: 'topmost',
          color_specs: ['#111111'],
        }],
        scratch: 'ignored',
      }) + '\n```'
    },
  }
  const answer = await enhanceDesignLayout(chat, '一张海报', { aspectRatio: '16:9' })
  const layout = JSON.parse(answer)
  assert.deepEqual(Object.keys(layout).sort(), ['canvas_settings', 'layers'])
  assert.equal(layout.canvas_settings.aspect_ratio, '16:9')
  assert.equal(layout.layers.length, 1)
  assert.ok(calls[0].system.includes('Figma-style caption'))
})

await check('design-layout enhancement refuses prose or a layout without layers', async () => {
  const chat = {
    available: () => true,
    label: () => 'chat-test',
    complete: async () => '这是一段普通提示词，不是 JSON。',
  }
  await assert.rejects(enhanceDesignLayout(chat, '海报'), /没有返回可用的版式 JSON/)
})

await check('runtime labels a layered result as composite + RGBA layers and stores layers/workflow', async () => {
  const urls = Array.from({ length: 4 }, (_, index) => `https://cdn.example/layer-${index}.png`)
  const requests = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    requests.push({ url, method: init.method ?? 'GET', body: init.body })
    if (url.endsWith('/images/edits')) {
      return new Response(JSON.stringify({ data: urls.map(url => ({ url })) }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('cdn.example/layer-')) {
      return new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }
  try {
    const appended = []
    const runtime = new ImageGenerationRuntime(
      () => ({
        channels: [{
          id: 'gateway', name: 'Gateway', apiUrl: 'https://gw.example/v1', apiUrlFull: false,
          watermark: true, autoReferenceLimit: true, protocol: 'auto', auth: 'api-key', apiKey: 'key',
          models: [{ alias: 'Design Layer 2 · 图片分层', id: 'design-layer-2' }], videoModels: [], musicModels: [],
        }],
        defaultChannelId: 'gateway',
      }),
      {
        append: async (entry) => {
          appended.push(entry)
          return [{ id: entry.id }]
        },
      },
    )
    const result = await runtime.run({
      mode: 'edit', model: 'Design Layer 2 · 图片分层', upstream: 'design-layer-2', prompt: '完整保留原图', size: '16:9',
      quality: 'auto', n: 1, detail: '', image: `data:image/png;base64,${TINY_PNG.toString('base64')}`,
      workflow: 'layers', layers: 3,
    })
    assert.deepEqual(result.images.map(image => image.label), ['合成图', '图层 1', '图层 2', '图层 3'])
    assert.equal(appended.length, 1)
    assert.equal(appended[0].workflow, 'layers')
    assert.equal(appended[0].layers, 3)
    assert.deepEqual(appended[0].images.map(image => image.label), ['合成图', '图层 1', '图层 2', '图层 3'])
    const submit = requests.find(request => request.url.endsWith('/images/edits'))
    assert.equal(submit.body.get('layers'), '3')
    assert.equal(submit.body.get('size'), '2048x1152')
  } finally {
    globalThis.fetch = originalFetch
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
