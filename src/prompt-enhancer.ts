/**
 * Prompt editing that runs on the deployment's own conversation model.
 *
 * The plugin no longer owns a chat endpoint: enhancement, polishing, listing
 * copy and the canvas light skills all ask the host conversation model through
 * {@link HostChatClient}, which `generation-runtime.ts` re-exports as
 * `HostChatSeam`. This module therefore owns the prompt wording and the answer
 * cleanup only — no addresses, no keys, no HTTP.
 */

/** One multimodal chat part, in the OpenAI wire shape the seams speak. */
export type ChatPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }

/** One chat request as the seams hand it to the host model. */
export interface ChatOptions {
  /** System brief: the role the answer is written in. */
  system: string
  /** Either a plain string or multimodal parts (images ride as data URLs). */
  content: string | readonly ChatPart[]
  /**
   * Sampling hints. A conversation-model turn owns its own sampling, so a host
   * that cannot honour these ignores them rather than refusing the request.
   */
  temperature?: number
  maxTokens?: number
  signal?: AbortSignal
}

/**
 * The host conversation model, narrowed to one question and one answer.
 *
 * `available()` is asked per call, never cached: the host can mount its agent
 * runtime after this plugin, and the user can switch models at any time.
 */
export interface HostChatClient {
  /** Whether a host model is currently reachable (services mounted + a model chosen). */
  available: () => boolean
  /** The label recorded on history entries (the model the host will use). */
  label: () => string
  /** Run one turn and return the assistant's visible text. */
  complete: (options: ChatOptions) => Promise<string>
}

/** What a code-render or planning call records as the model that answered. */
export interface ChatTarget {
  /** Model label; empty means no host model is reachable. */
  model: string
}

/** Remove reasoning-model artifacts from a chat model's visible content:
 *  complete `<think>…</think>` blocks first, then anything from a dangling
 *  unclosed `<think>` to the end of the text. Reasoning models inline these
 *  blocks in `message.content`; leaking them into the prompt box both pollutes
 *  the prompt and can push it past image models' length limits. */
export function stripReasoning(text: string): string {
  const withoutClosed = text.replace(/[\s\S]*?<\/think>/gi, '')
  const dangling = /<think/i.exec(withoutClosed)
  return (dangling === null ? withoutClosed : withoutClosed.slice(0, dangling.index)).trim()
}

/** Strip a fenced code block and pull the outermost JSON object/array out. */
export function jsonPayload(content: string): unknown {
  const cleaned = stripReasoning(content).replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const objectStart = cleaned.indexOf('{')
  const objectEnd = cleaned.lastIndexOf('}')
  const arrayStart = cleaned.indexOf('[')
  const arrayEnd = cleaned.lastIndexOf(']')
  const useArray = arrayStart >= 0 && arrayEnd > arrayStart && (objectStart < 0 || arrayStart < objectStart)
  const start = useArray ? arrayStart : objectStart
  const end = useArray ? arrayEnd : objectEnd
  if (start < 0 || end <= start) return undefined
  try { return JSON.parse(cleaned.slice(start, end + 1)) as unknown } catch { return undefined }
}

/** Refuse a chat call the host cannot answer, before any work is queued. */
function requireHostChat(chat: HostChatClient): void {
  if (!chat.available()) {
    throw new Error('当前没有可用的对话模型：请先在对话面板里选择一个模型')
  }
}

/**
 * Expand a concise image request into a production-ready image prompt.
 * @param chat - the host conversation model.
 * @param prompt - the user's short request.
 * @param signal - caller cancellation.
 * @returns the finished prompt with any reasoning artifacts removed.
 */
export async function enhancePrompt(chat: HostChatClient, prompt: string, signal?: AbortSignal): Promise<string> {
  requireHostChat(chat)
  const answer = await chat.complete({
    temperature: 0.7,
    system: 'You are an expert image-prompt editor. Expand the user request into one vivid, specific image-generation prompt. Preserve intent and language. Add only useful visual detail: subject, composition, lighting, materials, color, camera/style and quality. Return only the finished prompt, with no preface or markdown.',
    content: prompt,
    ...signal === undefined ? {} : { signal },
  })
  return stripReasoning(answer)
}

/**
 * Polish one existing generation prompt without changing its purpose.
 * @param chat - the host conversation model.
 * @param prompt - the prompt to rewrite.
 * @param signal - caller cancellation.
 * @returns the rewritten prompt with any reasoning artifacts removed.
 */
export async function polishPrompt(chat: HostChatClient, prompt: string, signal?: AbortSignal): Promise<string> {
  requireHostChat(chat)
  const answer = await chat.complete({
    temperature: 0.35,
    system: '你是电商生图提示词编辑。请在保持图片用途、商品事实、平台、语言和原有结构不变的前提下，润色文字并补充可执行的视觉细节，减少重复和空泛表达。只输出最终提示词，不要解释、标题或 Markdown。',
    content: prompt,
    ...signal === undefined ? {} : { signal },
  })
  return stripReasoning(answer)
}

/**
 * The Figma-style layout caption contract from the Ming-Image Design model
 * card. Design 2 accepts a JSON layout document as its prompt; feeding it a
 * prose paragraph loses the explicit coordinates, z-order and verbatim copy
 * that make the "exact" workflow different from ordinary text-to-image.
 */
const DESIGN_LAYOUT_SYSTEM_PROMPT = [
  'You are a senior visual designer and image-prompt engineer. Expand the user request into one precise, high-resolution Figma-style caption. Return only one JSON object, with no markdown fences or commentary.',
  'Use exactly two top-level keys. `canvas_settings` contains exactly `aspect_ratio`, `ambient_lighting`, and `image_style`. `layers` lists visible groups from background to topmost overlay. Every layer contains exactly `description`, `coordinates`, `hierarchy_and_relation`, and `color_specs`; `color_specs` is an array of hex colors.',
  '`coordinates` MUST be one string, never an object or array, in exactly this form: "cx: 0.500, cy: 0.500, w: 1.000, h: 1.000". Values are normalized; each bbox encloses its complete owned object and stays inside the canvas.',
  'A layer is one selectable visible semantic group: background, full person, coherent object, panel, card, row, or text block. Prefer the fewest groups that preserve the layout. Keep people and objects intact. Never create invisible parents, guides, placeholders, empty layers, duplicate summaries, or multiple owners for one element.',
  'Preserve every user-supplied rendered string character-for-character and as one contiguous string. Unless multiple visible copies are requested, it must occur exactly once across all description fields and zero times in hierarchy_and_relation. Quote it only where describing its visible rendering; refer to the related subject elsewhere with unquoted semantic wording. Enumerate intended copy, invent extra copy sparingly, and never hide content behind "other text", "remaining labels", or "etc."',
  'Describe concrete composition, typography, materials, texture, lighting, pose, and camera treatment without literary filler. Use hierarchy_and_relation only for ownership, alignment, containment, stacking, and occlusion.',
  'Infer structured layouts first. Use one complete layer per card and state its row and column. A compact secondary table may be one layer only if every header and cell is listed; otherwise use a visible shared frame when present, one complete header, and one complete layer per body row, binding values to columns and stating blanks. Enumerate sequences, schedules, spans, gaps, and vacant tracks in visual order. Do not mistake ordinary alignment for a table.',
  'Silently verify schema, string coordinates, Z-order, exact-text counts, geometry, bbox validity, and completeness before answering.',
].join('\n')

/** Accept only the two-key layout shape the Design 2 model card documents. */
function normalizedDesignLayout(value: unknown, aspectRatio: string): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const root = value as Record<string, unknown>
  if (root.canvas_settings === null || typeof root.canvas_settings !== 'object' || Array.isArray(root.canvas_settings)) return undefined
  if (!Array.isArray(root.layers) || root.layers.length === 0) return undefined
  const layers = root.layers.filter(layer => {
    if (layer === null || typeof layer !== 'object' || Array.isArray(layer)) return false
    const item = layer as Record<string, unknown>
    return typeof item.description === 'string'
      && item.description.trim() !== ''
      && typeof item.coordinates === 'string'
      && typeof item.hierarchy_and_relation === 'string'
      && Array.isArray(item.color_specs)
  })
  if (layers.length === 0) return undefined
  return {
    canvas_settings: { ...(root.canvas_settings as Record<string, unknown>), aspect_ratio: aspectRatio },
    layers,
  }
}

/**
 * Turn a brief into the structured layout prompt used by exact design mode.
 * The model answers JSON; this function validates the documented shape and
 * fails loudly instead of sending a half-parsed document to the image model.
 */
export async function enhanceDesignLayout(
  chat: HostChatClient,
  prompt: string,
  options: { aspectRatio?: string; signal?: AbortSignal } = {},
): Promise<string> {
  requireHostChat(chat)
  const ratio = options.aspectRatio !== undefined && /^\d+:\d+$/.test(options.aspectRatio.trim())
    ? options.aspectRatio.trim()
    : '1:1'
  const answer = await chat.complete({
    temperature: 0.25,
    system: DESIGN_LAYOUT_SYSTEM_PROMPT,
    content: `Design brief (preserve its language and every quoted string):\n${prompt}\n\nCanvas aspect ratio: ${ratio}`,
    ...options.signal === undefined ? {} : { signal: options.signal },
  })
  const parsed = jsonPayload(answer)
  const layout = normalizedDesignLayout(parsed, ratio)
  if (layout === undefined) {
    throw new Error('提示词增强没有返回可用的版式 JSON（需要 canvas_settings 与至少一个图层），请重试')
  }
  return JSON.stringify(layout, null, 2)
}
