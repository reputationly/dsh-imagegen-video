/**
 * Image models served by the 蒜狸 MaaS deployment that are present in
 * `GET /v1/models` but absent from the `ov/capabilities` snapshot the host
 * exposes.  They speak the same OpenAI-shaped image gateway used by the rest
 * of the studio, so we add them to the picker explicitly.
 *
 * Keep this list scoped to the deployment host: a different gateway must not
 * inherit models it does not serve.
 */
import type { GatewayModelOption } from './protocol.ts'

export const DESIGN_MODEL_ID = 'design2'
export const LAYER_MODEL_ID = 'design-layer-2'
export const QWEN_IMAGE_MODEL_ID = 'qwen-image-pro'

/** Options appended to the image picker when the deployment is the 蒜狸 MaaS host. */
export const EXTRA_IMAGE_MODELS: readonly GatewayModelOption[] = [
  { model: DESIGN_MODEL_ID, label: 'Design 2', isDefault: false },
  { model: QWEN_IMAGE_MODEL_ID, label: 'Qwen Image Pro', isDefault: false },
  { model: LAYER_MODEL_ID, label: 'Design Layer 2 · 图片分层', isDefault: false },
]

/** Whether a gateway base URL belongs to the known 蒜狸 MaaS host. */
export function isSuanliMaasHost(baseURL: string | undefined): boolean {
  if (baseURL === undefined || baseURL.trim() === '') return false
  try {
    return new URL(baseURL).hostname.toLowerCase() === 'maas.ovaijisuan.com'
  } catch {
    return false
  }
}

/** The extra image models available for this gateway, if any. */
export function extraImageModelsFor(baseURL: string | undefined): readonly GatewayModelOption[] {
  return isSuanliMaasHost(baseURL) ? EXTRA_IMAGE_MODELS : []
}

/** Append extra options without creating duplicate models or display aliases. */
export function mergeImageModelOptions(
  existing: readonly GatewayModelOption[],
  extras: readonly GatewayModelOption[],
): GatewayModelOption[] {
  const out = [...existing]
  for (const option of extras) {
    if (out.some(item => item.model === option.model || item.label === option.label)) continue
    out.push(option)
  }
  return out
}

/** The layer-decomposition model is only valid in its own workflow. */
export function isLayerOnlyModel(model: string | undefined): boolean {
  return model === LAYER_MODEL_ID
}

/** The structured-layout model used by exact design generation. */
export function isDesignModel(model: string | undefined): boolean {
  return model === DESIGN_MODEL_ID
}
