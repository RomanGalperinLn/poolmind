// Single place that names every model PoolMind uses, so the setup script,
// the app and the pool all agree.
import * as sdk from '@qvac/sdk'

export const LOCAL_LLM = { src: sdk.LLAMA_3_2_1B_INST_Q4_0, label: 'Llama 3.2 1B' }
export const STT = { src: sdk.WHISPER_EN_BASE_Q8_0, label: 'Whisper base.en' }
export const EMBEDDER = { src: sdk.EMBEDDINGGEMMA_300M_Q4_0, label: 'EmbeddingGemma 300M' }
export const VAD = sdk.VAD_SILERO_5_1_2

// Pool model choices. Override with POOL_MODEL=<key>.
// src: a QVAC registry constant, or an https URL / local path to a GGUF (cached by QVAC on first use).
// sizeGB = weights file; nLayers = transformer blocks; noThink = Qwen3 hybrid model whose thinking we switch off.
const HF = 'https://huggingface.co'
export const POOL_MODELS = {
  // Default. Mixture-of-experts (~3B active params per token), so fast for its size; ~18.6 GB does not
  // fit a 24 GB Mac's default GPU budget (~16 GB) or a 16 GB laptop alone, but fits split across both.
  'qwen3-30b-a3b': { src: `${HF}/unsloth/Qwen3-30B-A3B-Instruct-2507-GGUF/resolve/main/Qwen3-30B-A3B-Instruct-2507-Q4_K_M.gguf`, label: 'Qwen3 30B', sizeGB: 18.6, nLayers: 48 },
  // Backup if the 30B is too slow or not downloaded: fits one laptop, so drop the "neither could run it" claim.
  'qwen2.5-14b': { src: `${HF}/bartowski/Qwen2.5-14B-Instruct-GGUF/resolve/main/Qwen2.5-14B-Instruct-Q4_K_M.gguf`, label: 'Qwen2.5 14B', sizeGB: 9.0, nLayers: 48 },
  'qwen3-8b': { src: sdk.QWEN3_8B_INST_Q4_K_M, label: 'Qwen3 8B', sizeGB: 5.0, nLayers: 36, noThink: true },
  'qwen3-4b': { src: sdk.QWEN3_4B_INST_Q4_K_M, label: 'Qwen3 4B', sizeGB: 2.5, nLayers: 36, noThink: true },
  // ~0.8 GB test model: get the RPC link working before the big model has downloaded.
  'llama-1b': { src: sdk.LLAMA_3_2_1B_INST_Q4_0, label: 'Llama 3.2 1B (test)', sizeGB: 0.8, nLayers: 16 }
}

export function poolModel() {
  const key = process.env.POOL_MODEL || 'qwen3-30b-a3b'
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
