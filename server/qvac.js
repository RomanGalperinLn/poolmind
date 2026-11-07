// The QVAC local model on this laptop: Quick mode and the automatic fallback for Deep.
import { loadModel, completion } from '@qvac/sdk'
import { LOCAL_LLM } from './models.js'
import { defaultGpuDevice } from './devices.js'

let modelId = null

// Without CUDA the SDK would try Vulkan next, i.e. the Intel Iris Xe on the Windows laptop; use the CPU.
function localDevice() {
  return process.platform !== 'darwin' && defaultGpuDevice() === 'CPU' ? { device: 'cpu' } : {}
}
export const localState = { state: 'idle', error: null, model: LOCAL_LLM.label }

export async function initLocalModel() {
  localState.state = 'loading'
  try {
    modelId = await loadModel({ modelSrc: LOCAL_LLM.src, modelConfig: { ctx_size: 4096, predict: 450, ...localDevice() } })
    localState.state = 'ready'
    console.log(`✓ ${LOCAL_LLM.label} loaded (QVAC local model)`)
  } catch (error) {
    Object.assign(localState, { state: 'error', error: error.message })
    console.error(`✖ ${LOCAL_LLM.label} failed to load:`, error)
  }
}

// The SDK worker should not run two generations on the same model at once.
let queue = Promise.resolve()

/**
 * Stream an answer from the local model.
 * @param {{role: string, content: string}[]} history
 * @param {(text: string) => void} onToken
 */
export function localComplete(history, onToken) {
  const task = queue.catch(() => {}).then(async () => {
    if (!modelId) throw new Error('Local model not loaded yet')
    const started = Date.now()
    let firstTokenMs = null
    let tokens = 0
    const run = completion({ modelId, history, stream: true })
    for await (const event of run.events) {
      if (event.type !== 'contentDelta') continue
      firstTokenMs ??= Date.now() - started
      tokens++
      onToken(event.text)
    }
    const final = await run.final
    const ms = Date.now() - started
    return { text: final.contentText, tokensPerSecond: final.stats?.tokensPerSecond ?? tokens / (ms / 1000), firstTokenMs, ms }
  })
  queue = task
  return task
}

export const localModelLabel = LOCAL_LLM.label
