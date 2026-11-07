// Single place that names every model PoolMind uses, so the setup script,
// the app and the pool all agree.
import * as sdk from '@qvac/sdk'

export const LOCAL_LLM = { src: sdk.LLAMA_3_2_1B_INST_Q4_0, label: 'Llama 3.2 1B' }
export const STT = { src: sdk.WHISPER_EN_BASE_Q8_0, label: 'Whisper base.en' }
export const EMBEDDER = { src: sdk.EMBEDDINGGEMMA_300M_Q4_0, label: 'EmbeddingGemma 300M' }
export const VAD = sdk.VAD_SILERO_5_1_2

// Pool model choices. Override with POOL_MODEL=<key>. sizeGB = weights file; nLayers = transformer blocks.
export const POOL_MODELS = {
  'qwen3-8b': { src: sdk.QWEN3_8B_INST_Q4_K_M, label: 'Qwen3 8B', sizeGB: 5.0, nLayers: 36 },
  'qwen3-4b': { src: sdk.QWEN3_4B_INST_Q4_K_M, label: 'Qwen3 4B', sizeGB: 2.5, nLayers: 36 },
  'llama-1b': { src: sdk.LLAMA_3_2_1B_INST_Q4_0, label: 'Llama 3.2 1B (test)', sizeGB: 0.8, nLayers: 16 },
  'qwen3.6-27b': { src: sdk.QWEN3_6_27B_MULTIMODAL_Q4_K_XL, label: 'Qwen3.6 27B', sizeGB: 17.6, nLayers: 64 }
}

export function poolModel() {
  const key = process.env.POOL_MODEL || 'qwen3-8b'
  const model = POOL_MODELS[key]
  if (!model) throw new Error(`Unknown POOL_MODEL "${key}". Options: ${Object.keys(POOL_MODELS).join(', ')}`)
  return { key, ...model }
}

// English -> X Bergamot models that work fully offline once downloaded.
export const TRANSLATION_TARGETS = {
  es: { src: sdk.BERGAMOT_EN_ES, label: 'Español' },
  fr: { src: sdk.BERGAMOT_EN_FR, label: 'Français' },
  de: { src: sdk.BERGAMOT_EN_DE, label: 'Deutsch' },
  it: { src: sdk.BERGAMOT_EN_IT, label: 'Italiano' },
  pt: { src: sdk.BERGAMOT_EN_PT, label: 'Português' },
  zh: { src: sdk.BERGAMOT_EN_ZH, label: '中文' },
  ja: { src: sdk.BERGAMOT_EN_JA, label: '日本語' },
  ko: { src: sdk.BERGAMOT_EN_KO, label: '한국어' },
  ar: { src: sdk.BERGAMOT_EN_AR, label: 'العربية' },
  hi: { src: sdk.BERGAMOT_EN_HI, label: 'हिन्दी' },
  ru: { src: sdk.BERGAMOT_EN_RU, label: 'Русский' },
  tr: { src: sdk.BERGAMOT_EN_TR, label: 'Türkçe' },
  vi: { src: sdk.BERGAMOT_EN_VI, label: 'Tiếng Việt' },
  pl: { src: sdk.BERGAMOT_EN_PL, label: 'Polski' }
}
