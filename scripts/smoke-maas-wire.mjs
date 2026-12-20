// 自家 MaaS 的线级契约：拦 fetch，断言真正发出去的请求体。
// 覆盖三件容易错的事：聚合模型不发 size、参考族走 metadata.src_ref_images、
// 首尾帧走顶层 images + image_mode。全程不联网。
import assert from 'node:assert/strict'
import { generateImage } from '../src/engine.ts'
import { generateVideo } from '../src/video-engine.ts'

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

/** 一张最小的合法 PNG（校验用的 IEND 块在尾部）。 */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const API = 'https://gw.example/v1'
const IMAGE_UPSTREAM = { apiUrl: API, apiKey: 'sk-test', protocol: 'images' }
const VIDEO_UPSTREAM = { apiUrl: API, apiKey: 'sk-test' }

/**
 * 装一个假的 fetch，按「URL + 方法」分派。返回 (requests, restore)。
 *
 * 用谓词而不是子串匹配：提交是 `POST /videos`，轮询是 `GET /videos/{id}`，
 * 同一个子串会把两者混成一个，轮询就会一直拿到提交响应而挂住。
 * @param handlers - [谓词, 响应构造器] 列表，按顺序匹配
 */
function stubFetch(handlers) {
  const requests = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url)
    const method = init.method ?? 'GET'
    requests.push({ url: href, method, body: init.body, headers: init.headers })
    for (const [match, respond] of handlers) {
      if (match(href, method)) return respond(href, init)
    }
    throw new Error(`unexpected fetch: ${method} ${href}`)
  }
  return { requests, restore: () => { globalThis.fetch = original } }
}

/** 提交体捕获用：POST 到 /videos。 */
const isVideoSubmit = (href, method) => method === 'POST' && href.endsWith('/videos')

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
})

const imageRequest = (model, extra = {}) => ({
  mode: 'generate',
  model,
  prompt: '一只猫',
  size: '16:9',
  quality: '2k',
  n: 1,
  detail: '',
  ...extra,
})

/** 上一次提交体（JSON）解析结果。 */
const jsonBodyOf = request => JSON.parse(String(request.body))

// ------------------------------------------------------------------ 图片
await check('聚合模型 minimax-h3-image-enhanced 自动画幅时不发 size', async () => {
  const stub = stubFetch([
    [(href, method) => method === 'POST' && href.endsWith('/images/generations'), () => json({ data: [{ url: 'https://cdn.example/a.png' }] })],
    [(href) => href.endsWith('.png'), () => new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })],
  ])
  try {
    await generateImage(IMAGE_UPSTREAM, imageRequest('minimax-h3-image-enhanced', { size: 'auto' }))
  } finally {
    stub.restore()
  }
  const submit = stub.requests.find(request => request.url.includes('/images/generations'))
  assert.ok(submit !== undefined, '没有发出 /images/generations')
  const body = jsonBodyOf(submit)
  assert.equal(body.model, 'minimax-h3-image-enhanced')
  assert.equal('size' in body, false, '聚合模型不能带 size，否则网关 PE 不会自动定画幅')
  assert.equal('quality' in body, false, '网关不认 OpenAI 的 quality 档位')
})

await check('聚合模型 minimax-h3-image-enhanced 显式比例仍发 2K 档尺寸', async () => {
  const stub = stubFetch([
    [(href, method) => method === 'POST' && href.endsWith('/images/generations'), () => json({ data: [{ url: 'https://cdn.example/a2.png' }] })],
    [(href) => href.endsWith('.png'), () => new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })],
  ])
  try {
    await generateImage(IMAGE_UPSTREAM, imageRequest('minimax-h3-image-enhanced', { size: '16:9' }))
  } finally {
    stub.restore()
  }
  const submit = stub.requests.find(request => request.url.includes('/images/generations'))
  const body = jsonBodyOf(submit)
  assert.equal(body.size, '2720x1536')
})

await check('裸模型 minimax-h3-image 发 2K 档像素尺寸', async () => {
  const stub = stubFetch([
    [(href, method) => method === 'POST' && href.endsWith('/images/generations'), () => json({ data: [{ url: 'https://cdn.example/b.png' }] })],
    [(href) => href.endsWith('.png'), () => new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })],
  ])
  try {
    await generateImage(IMAGE_UPSTREAM, imageRequest('minimax-h3-image', { size: '16:9' }))
  } finally {
    stub.restore()
  }
  const body = jsonBodyOf(stub.requests.find(request => request.url.includes('/images/generations')))
  assert.equal(body.size, '2720x1536', '16:9 必须换成 2K 档的 2720x1536')
  assert.equal('aspect_ratio' in body, false, '网关的图片链路不读 aspect_ratio')
})

await check('3:2 使用 2K 档的真实 3:2 像素尺寸', async () => {
  const stub = stubFetch([
    [(href, method) => method === 'POST' && href.endsWith('/images/generations'), () => json({ data: [{ url: 'https://cdn.example/a3.png' }] })],
    [(href) => href.endsWith('.png'), () => new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })],
  ])
  try {
    await generateImage(IMAGE_UPSTREAM, imageRequest('minimax-h3-image-enhanced', { size: '3:2' }))
  } finally {
    stub.restore()
  }
  const submit = stub.requests.find(request => request.url.includes('/images/generations'))
  assert.equal(jsonBodyOf(submit).size, '2496x1664')
})

await check('未知比例回落到 2K 正方形，而不是发一个会被 400 的低分辨率', async () => {
  const stub = stubFetch([
    [(href, method) => method === 'POST' && href.endsWith('/images/generations'), () => json({ data: [{ url: 'https://cdn.example/c.png' }] })],
    [(href) => href.endsWith('.png'), () => new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })],
  ])
  try {
    await generateImage(IMAGE_UPSTREAM, imageRequest('minimax-h3-image', { size: 'auto' }))
  } finally {
    stub.restore()
  }
  const body = jsonBodyOf(stub.requests.find(request => request.url.includes('/images/generations')))
  assert.equal(body.size, '2048x2048')
})

await check('标注重绘的原图画幅 annotationCanvas 两个 H3 模型都原样发', async () => {
  for (const model of ['minimax-h3-image', 'minimax-h3-image-enhanced']) {
    const stub = stubFetch([
      [(href, method) => method === 'POST' && href.endsWith('/images/generations'), () => json({ data: [{ url: 'https://cdn.example/d.png' }] })],
      [(href) => href.endsWith('.png'), () => new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })],
    ])
    try {
      await generateImage(IMAGE_UPSTREAM, imageRequest(model, { size: '1:1', annotationCanvas: '2496x1664' }))
    } finally {
      stub.restore()
    }
    const body = jsonBodyOf(stub.requests.find(request => request.url.includes('/images/generations')))
    assert.equal(body.size, '2496x1664', model)
  }
})

await check('图生图向 new-api 请求异步任务并轮询 image.generation.job', async () => {
  const job = body => new Response(JSON.stringify(body), {
    status: 202,
    headers: {
      'content-type': 'application/json',
      location: '/v1/images/generations/task_img_1',
      'retry-after': '1',
    },
  })
  const stub = stubFetch([
    [(href, method) => method === 'POST' && href.endsWith('/images/edits'), () => job({ id: 'task_img_1', object: 'image.generation.job', status: 'queued' })],
    [(href, method) => method === 'GET' && href.endsWith('/images/generations/task_img_1'), () => json({ id: 'task_img_1', object: 'image.generation.job', status: 'completed', data: [{ url: 'https://cdn.example/async.png' }] })],
    [(href) => href.endsWith('async.png'), () => new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })],
  ])
  try {
    await generateImage(IMAGE_UPSTREAM, imageRequest('minimax-h3-image', {
      mode: 'edit',
      image: `data:image/png;base64,${TINY_PNG.toString('base64')}`,
    }))
  } finally {
    stub.restore()
  }
  const submit = stub.requests.find(request => request.method === 'POST' && request.url.endsWith('/images/edits'))
  assert.ok(submit !== undefined, '没有发出 /images/edits')
  assert.equal(submit.headers['X-New-Api-Async'], 'true', 'multipart edits 必须用 header 打开异步')
  assert.ok(stub.requests.some(request => request.method === 'GET' && request.url.endsWith('/images/generations/task_img_1')), '没有轮询图片任务')
})

// ------------------------------------------------- 精确生图 / 图生图 / 分层
const tinyDataUrl = `data:image/png;base64,${TINY_PNG.toString('base64')}`

await check('design2 文生图只发 size，比例为 1:1 时走 2K 档 2048 方图', async () => {
  const stub = stubFetch([
    [(href, method) => method === 'POST' && href.endsWith('/images/generations'), () => json({ data: [{ url: 'https://cdn.example/design2.png' }] })],
    [(href) => href.endsWith('.png'), () => new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })],
  ])
  try {
    await generateImage(IMAGE_UPSTREAM, imageRequest('design2', { size: '1:1', workflow: 'design' }))
  } finally {
    stub.restore()
  }
  const body = jsonBodyOf(stub.requests.find(request => request.url.endsWith('/images/generations')))
  assert.equal(body.model, 'design2')
  assert.equal(body.size, '2048x2048')
  assert.equal('quality' in body, false, 'design2 不认 OpenAI quality')
})

await check('design2 图生图走 multipart /images/edits 并带参考图', async () => {
  const stub = stubFetch([
    [(href, method) => method === 'POST' && href.endsWith('/images/edits'), () => json({ data: [{ url: 'https://cdn.example/design2-edit.png' }] })],
    [(href) => href.endsWith('.png'), () => new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })],
  ])
  try {
    await generateImage(IMAGE_UPSTREAM, imageRequest('design2', { mode: 'edit', size: '1:1', image: tinyDataUrl }))
  } finally {
    stub.restore()
  }
  const submit = stub.requests.find(request => request.url.endsWith('/images/edits'))
  assert.ok(submit !== undefined, '没有发出 /images/edits')
  assert.ok(submit.body instanceof FormData, '参考图编辑走 multipart FormData')
  assert.equal(submit.body.get('model'), 'design2')
  assert.equal(submit.body.get('size'), '2048x2048')
  assert.equal(submit.body.get('image') instanceof Blob, true, '参考图作为文件部分上传')
})

await check('qwen-image-pro 文生图走官方 2K 比例尺寸并显式开启 prompt_extend', async () => {
  const stub = stubFetch([
    [(href, method) => method === 'POST' && href.endsWith('/images/generations'), () => json({ data: [{ url: 'https://cdn.example/qwen.png' }] })],
    [(href) => href.endsWith('.png'), () => new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })],
  ])
  try {
    await generateImage(IMAGE_UPSTREAM, imageRequest('qwen-image-pro', { size: '16:9' }))
  } finally {
    stub.restore()
  }
  const body = jsonBodyOf(stub.requests.find(request => request.url.endsWith('/images/generations')))
  assert.equal(body.model, 'qwen-image-pro')
  assert.equal(body.size, '2688x1536')
  assert.equal(body.prompt_extend, true)
  assert.equal('quality' in body, false)
})

await check('qwen-image-pro 图生图 multipart 带 prompt_extend=false 与 4:3 官方尺寸', async () => {
  const stub = stubFetch([
    [(href, method) => method === 'POST' && href.endsWith('/images/edits'), () => json({ data: [{ url: 'https://cdn.example/qwen-edit.png' }] })],
    [(href) => href.endsWith('.png'), () => new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })],
  ])
  try {
    await generateImage(IMAGE_UPSTREAM, imageRequest('qwen-image-pro', {
      mode: 'edit', size: '4:3', image: tinyDataUrl, promptExtend: false,
    }))
  } finally {
    stub.restore()
  }
  const submit = stub.requests.find(request => request.url.endsWith('/images/edits'))
  assert.ok(submit !== undefined)
  assert.equal(submit.body.get('model'), 'qwen-image-pro')
  assert.equal(submit.body.get('size'), '2368x1728')
  assert.equal(submit.body.get('prompt_extend'), 'false')
  assert.equal(submit.body.get('image') instanceof Blob, true)
})

await check('design-layer-2 唯一接受参考图和 layers 字段，并返回全部图层', async () => {
  const urls = Array.from({ length: 4 }, (_, index) => `https://cdn.example/layer-${index}.png`)
  const stub = stubFetch([
    [(href, method) => method === 'POST' && href.endsWith('/images/edits'), () => json({ data: urls.map(url => ({ url })) })],
    [(href) => href.includes('layer-'), () => new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })],
  ])
  try {
    const result = await generateImage(IMAGE_UPSTREAM, imageRequest('design-layer-2', {
      mode: 'edit', size: '16:9', image: tinyDataUrl, layers: 3, workflow: 'layers', n: 4,
    }))
    assert.equal(result.images.length, 4, '生成器要保留四个响应图层，不要只取第一张')
  } finally {
    stub.restore()
  }
  const submits = stub.requests.filter(request => request.url.endsWith('/images/edits'))
  assert.equal(submits.length, 1, '一个 layers 请求就是一个独立任务，不能按 n=4 重复四次')
  const form = submits[0].body
  assert.equal(form.get('model'), 'design-layer-2')
  assert.equal(form.get('size'), '2048x1152')
  assert.equal(form.get('layers'), '3')
  assert.equal(form.get('prompt_extend'), null)
  assert.equal(form.get('quality'), null)
  assert.equal(submits[0].headers['X-New-Api-Async'], undefined, 'layers must use the sync edit response: the async job only kept the composite')
})

await check('design-layer-2 只在图生图层模式运行，层数越界在发请求前失败', async () => {
  await assert.rejects(
    generateImage(IMAGE_UPSTREAM, imageRequest('design-layer-2', { size: '1:1' })),
    error => error.code === 'layers-require-reference',
  )
  await assert.rejects(
    generateImage(IMAGE_UPSTREAM, imageRequest('design-layer-2', { mode: 'edit', size: '1:1', image: tinyDataUrl, layers: 11 })),
    error => error.code === 'layers-invalid',
  )
})

// ------------------------------------------------------------------ 视频
const videoRequest = (model, mode, extra = {}) => ({
  mode,
  model,
  prompt: '镜头推进',
  aspectRatio: '16:9',
  resolution: '768P',
  seconds: 5,
  ...extra,
})

const dataUrl = base64 => `data:image/png;base64,${base64}`

const failedPoll = () => json({ status: 'failed', error: { message: 'stub-failure' } })

await check('首尾帧提交带 image_mode 与顶层 images，成品读 metadata.url', async () => {
  const stub = stubFetch([
    [(href) => href.endsWith('/ov/files'), () => json({ url: 'https://cdn.example/ref.png' })],
    [isVideoSubmit, () => json({ id: 'task_1', status: 'queued' })],
    [(href, method) => method === 'GET' && href.includes('/videos/'), failedPoll],
  ])
  let submit
  try {
    await generateVideo(VIDEO_UPSTREAM, videoRequest('minimax-h3-2k', 'keyframe', {
      firstFrame: dataUrl(TINY_PNG.toString('base64')),
      lastFrame: dataUrl(TINY_PNG.toString('base64')),
    }))
  } catch {
    // 轮询按 stub 返回 failed 结束，提交体已经捕获到了。
  } finally {
    submit = stub.requests.find(request => isVideoSubmit(request.url, request.method))
    stub.restore()
  }
  assert.ok(submit !== undefined, '没有发出视频提交')
  const body = jsonBodyOf(submit)
  assert.equal(body.model, 'minimax-h3-2k')
  assert.equal(body.metadata.image_mode, 'first-last-frame')
  assert.equal(body.metadata.resolution, '768P')
  assert.ok(Array.isArray(body.images) && body.images.length === 2, '首尾帧应放在顶层 images')
  assert.equal(body.image, undefined, '两张帧时不能只发一张')
})

await check('参考族把参考图放 metadata.src_ref_images，不占顶层 images', async () => {
  const stub = stubFetch([
    [(href) => href.endsWith('/ov/files'), () => json({ url: 'https://cdn.example/ref.png' })],
    [isVideoSubmit, () => json({ id: 'task_2', status: 'queued' })],
    [(href, method) => method === 'GET' && href.includes('/videos/'), failedPoll],
  ])
  let submit
  try {
    await generateVideo(VIDEO_UPSTREAM, videoRequest('minimax-h3-ref-2k', 'reference', {
      image: dataUrl(TINY_PNG.toString('base64')),
      images: [dataUrl(TINY_PNG.toString('base64'))],
    }))
  } catch {
    // 后续轮询不在本用例范围内。
  } finally {
    submit = stub.requests.find(request => isVideoSubmit(request.url, request.method))
    stub.restore()
  }
  assert.ok(submit !== undefined, '没有发出视频提交')
  const body = jsonBodyOf(submit)
  assert.equal(body.metadata.image_mode, 'reference')
  assert.ok(Array.isArray(body.metadata.src_ref_images), '参考图必须进 metadata.src_ref_images')
  assert.equal(body.metadata.src_ref_images.length, 2)
  assert.equal(body.image, undefined, '参考图不能被当成首帧')
})

await check('单图模式用顶层 image，不传 image_mode（让网关按 i2v 推断）', async () => {
  const stub = stubFetch([
    [(href) => href.endsWith('/ov/files'), () => json({ url: 'https://cdn.example/first.png' })],
    [isVideoSubmit, () => json({ id: 'task_3', status: 'queued' })],
    [(href, method) => method === 'GET' && href.includes('/videos/'), failedPoll],
  ])
  let submit
  try {
    await generateVideo(VIDEO_UPSTREAM, videoRequest('minimax-h3-fl2va', 'image', {
      image: dataUrl(TINY_PNG.toString('base64')),
    }))
  } catch {
    // 同上。
  } finally {
    submit = stub.requests.find(request => isVideoSubmit(request.url, request.method))
    stub.restore()
  }
  const body = jsonBodyOf(submit)
  assert.ok(typeof body.image === 'string' && body.image.startsWith('https://'), '首帧应是上传后的 URL')
  assert.equal(body.metadata.image_mode, undefined)
})

await check('文生视频不发任何素材字段', async () => {
  const stub = stubFetch([
    [isVideoSubmit, () => json({ id: 'task_4', status: 'queued' })],
    [(href, method) => method === 'GET' && href.includes('/videos/'), failedPoll],
  ])
  let submit
  try {
    await generateVideo(VIDEO_UPSTREAM, videoRequest('minimax-h3-2k', 'text'))
  } catch {
    // 同上。
  } finally {
    submit = stub.requests.find(request => isVideoSubmit(request.url, request.method))
    stub.restore()
  }
  const body = jsonBodyOf(submit)
  assert.equal(body.image, undefined)
  assert.equal(body.images, undefined)
  assert.equal(body.duration, 5)
  assert.equal(body.metadata.generate_audio, true)
})

await check('h3-v2 的 2K 通过 metadata.resolution 明确请求（服务端超分）', async () => {
  const stub = stubFetch([
    [isVideoSubmit, () => json({ id: 'task_h3_2k', status: 'queued' })],
    [(href, method) => method === 'GET' && href.endsWith('/videos/task_h3_2k'), failedPoll],
  ])
  let submit
  try {
    await generateVideo(VIDEO_UPSTREAM, videoRequest('minimax-h3-2k', 'text', { resolution: '2K' }))
  } catch {
    // The stub's failed poll ends the request after the captured submit.
  } finally {
    submit = stub.requests.find(request => isVideoSubmit(request.url, request.method))
    stub.restore()
  }
  assert.ok(submit !== undefined)
  const body = jsonBodyOf(submit)
  assert.equal(body.metadata.resolution, '2K')
  assert.equal(body.metadata.image_mode, undefined, 'text-to-video is left for the gateway to infer')
})

await check('RelayVSR 上传源视频后提交 metadata.video，并从轮询读取超分成片', async () => {
  const stub = stubFetch([
    [(href, method) => method === 'POST' && href.endsWith('/ov/files'), () => json({ url: 'https://media.example.test/source.mp4' })],
    [isVideoSubmit, () => json({ id: 'task_up_1', status: 'queued' })],
    [(href, method) => method === 'GET' && href.endsWith('/videos/task_up_1'), () => json({ id: 'task_up_1', status: 'completed', progress: 100, metadata: { url: 'https://cdn.example/upscaled.mp4' } })],
    [(href) => href.endsWith('upscaled.mp4'), () => new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'video/mp4' } })],
  ])
  let result
  try {
    result = await generateVideo(VIDEO_UPSTREAM, videoRequest('relayvsr', 'upscale', {
      prompt: '超分这段视频',
      sourceVideo: `data:video/mp4;base64,${TINY_PNG.toString('base64')}`,
    }))
  } finally {
    stub.restore()
  }
  const upload = stub.requests.find(request => request.url.endsWith('/ov/files'))
  assert.ok(upload !== undefined, '/ov/files was not called')
  assert.ok(upload.body instanceof FormData)
  const uploaded = upload.body.get('file')
  assert.ok(uploaded instanceof Blob)
  assert.match(uploaded.name, /\.mp4$/, 'the uploaded file keeps a video extension')
  const submit = stub.requests.find(request => isVideoSubmit(request.url, request.method))
  assert.ok(submit !== undefined, 'RelayVSR submit was not issued')
  const body = jsonBodyOf(submit)
  assert.equal(body.model, 'relayvsr')
  assert.equal(body.prompt, '超分这段视频')
  assert.equal(body.metadata.video, 'https://media.example.test/source.mp4')
  assert.equal('duration' in body, false, 'super-resolution keeps the source duration')
  assert.equal('seconds' in body, false)
  assert.equal(result.videos.length, 1)
  assert.equal(result.videos[0].mime, 'video/mp4')
  assert.ok(stub.requests.some(request => request.method === 'GET' && request.url.endsWith('/videos/task_up_1')))
})

await check('RelayVSR 没有源视频时在发请求前失败', async () => {
  await assert.rejects(
    generateVideo(VIDEO_UPSTREAM, videoRequest('relayvsr', 'upscale', { prompt: '超分' })),
    error => error.code === 'video-bad-upscale-source',
  )
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
