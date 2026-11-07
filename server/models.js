// Single place that names every model PoolMind uses, so the setup script,
// the app and the pool coordinator all agree.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as sdk from '@qvac/sdk'

export const LOCAL_LLM = { src: sdk.LLAMA_3_2_1B_INST_Q4_0, label: 'Llama 3.2 1B' }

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
  return { key, ...model, src: cachedFile(model.src) ?? model.src }
}

/**
 * For a URL source already downloaded by `npm run setup -- --pool`, the cached file in QVAC's model
 * folder (~/.qvac/models/<hash>_<filename>). Loading it by path skips the network check against the
 * URL, so the pool also starts with Wi-Fi off.
 */
function cachedFile(src) {
  if (typeof src !== 'string' || !/^https?:\/\//.test(src)) return null
  const name = decodeURIComponent(src.split('/').pop())
  const dir = path.join(os.homedir(), '.qvac', 'models')
  try {
    const hit = fs.readdirSync(dir).find((f) => f.endsWith(`_${name}`) && fs.statSync(path.join(dir, f)).size > 100 * 1024 ** 2)
    return hit ? path.join(dir, hit) : null
  } catch {
    return null
  }
}
