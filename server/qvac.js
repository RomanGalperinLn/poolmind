// All on-device AI for this laptop: speech-to-text, translation, small LLM and embeddings.
// Everything goes through @qvac/sdk; nothing leaves the machine.
import { loadModel, transcribe, translate, completion, embed } from '@qvac/sdk'
import { LOCAL_LLM, STT, EMBEDDER, VAD, TRANSLATION_TARGETS } from './models.js'

const ids = { llm: null, stt: null, embedder: null }
const translators = new Map() // lang -> Promise<modelId>
export const loadState = { llm: 'idle', stt: 'idle', embedder: 'idle', error: null }

// The SDK worker should not run two jobs on the same model at once; queue per model.
const queues = new Map()
function serial(key, task) {
  const prev = queues.get(key) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(task)
  queues.set(key, next)
  return next
}

async function loadOne(key, label, modelSrc, modelConfig) {
  loadState[key] = 'loading'
  try {
    ids[key] = await loadModel({ modelSrc, modelConfig })
    loadState[key] = 'ready'
    console.log(`✓ ${label} loaded`)
  } catch (error) {
    loadState[key] = 'error'
    loadState.error = `${label}: ${error.message}`
    console.error(`✖ ${label} failed to load:`, error)
  }
}

export async function initLocalModels() {
  // Sequential: parallel loads compete for the same GPU and disk.
  await loadOne('stt', STT.label, STT.src, {
    vadModelSrc: VAD,
    audio_format: 'f32le',
    strategy: 'greedy',
    language: 'en',
    translate: false,
    no_timestamps: true,
    suppress_blank: true,
    suppress_nst: true,
    temperature: 0.0
  })
  await loadOne('llm', LOCAL_LLM.label, LOCAL_LLM.src, { ctx_size: 4096, predict: 450 })
  await loadOne('embedder', EMBEDDER.label, EMBEDDER.src, {})
}

/** @param {Buffer} pcm mono 16 kHz float32 little-endian samples */
export async function transcribePcm(pcm) {
  if (!ids.stt) throw new Error('Speech-to-text model not loaded yet')
  const started = Date.now()
  const text = await serial('stt', () => transcribe({ modelId: ids.stt, audioChunk: pcm }))
  return { text: String(text).trim(), ms: Date.now() - started }
}

function translatorFor(lang) {
  if (!translators.has(lang)) {
    const target = TRANSLATION_TARGETS[lang]
    if (!target) throw new Error(`No offline translation model for "${lang}"`)
    const loading = loadModel({
      modelSrc: target.src,
      modelConfig: { engine: 'Bergamot', from: 'en', to: lang, beamsize: 1, normalize: 1 }
    })
    loading.catch(() => translators.delete(lang))
    translators.set(lang, loading)
  }
  return translators.get(lang)
}

export async function translateText(text, lang) {
  const modelId = await translatorFor(lang)
  return serial(`tr-${lang}`, async () => {
    const result = translate({ modelId, text, modelType: 'nmtcpp-translation', stream: false })
    return String(await result.text).trim()
  })
}

/** @returns {Promise<number[][]>} */
export async function embedTexts(texts) {
  if (!ids.embedder) throw new Error('Embedding model not loaded yet')
  const { embedding } = await serial('embed', () => embed({ modelId: ids.embedder, text: texts }))
  return embedding
}

export function embedderReady() {
  return Boolean(ids.embedder)
}

/**
 * Stream an answer from the small on-device model.
 * @param {{role: string, content: string}[]} history
 * @param {(text: string) => void} onToken
 */
export async function localComplete(history, onToken) {
  if (!ids.llm) throw new Error('Local LLM not loaded yet')
  return serial('llm', async () => {
    const started = Date.now()
    const run = completion({ modelId: ids.llm, history, stream: true })
    let tokens = 0
    for await (const event of run.events) {
      if (event.type === 'contentDelta') {
        tokens++
        onToken(event.text)
      }
    }
    const final = await run.final
    const seconds = (Date.now() - started) / 1000
    return {
      text: final.contentText,
      tokensPerSecond: final.stats?.tokensPerSecond ?? tokens / seconds,
      ms: Date.now() - started
    }
  })
}

export const localModelLabel = LOCAL_LLM.label
