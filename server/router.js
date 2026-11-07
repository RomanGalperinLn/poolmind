// Quick → this laptop's QVAC model. Deep → the pool, falling back to local if it is down,
// errors, or times out. Emits a small event stream the UI renders as it arrives.
import { localComplete, localModelLabel } from './qvac.js'
import { poolComplete, isReady, markDown, poolSnapshot } from './pool.js'
import { contextFor } from './rag.js'

const BASE = `You are PoolMind, a study assistant for international university students.
Answer using the lecture transcript excerpts when they are relevant; if they do not cover the question, say so briefly and answer from general knowledge.
Write maths in plain text (for example: p - y, x^2), not LaTeX.`

const STYLE = {
  quick: 'Be brief: at most 4 sentences.',
  deep: 'Explain carefully and step by step, like a good tutor. Use short paragraphs or a numbered list. Keep it under 250 words.'
}

function buildMessages(context, question, mode) {
  const transcript = context.text ? `\n\nLecture transcript excerpts:\n${context.text}` : '\n\n(No lecture transcript yet.)'
  return [
    { role: 'system', content: `${BASE}\n${STYLE[mode]}${transcript}` },
    { role: 'user', content: question }
  ]
}

/** "Pool · MacBook + Windows · Qwen3 30B" for small pools, "Pool · 5 laptops · …" for big ones. */
function poolLabel(names, model) {
  const who = names.length <= 3 ? names.join(' + ') : `${names.length} laptops`
  return `Pool · ${who} · ${model}`
}

/**
 * @param {{question: string, mode: 'quick' | 'deep'}} request
 * @param {(event: object) => void} emit
 */
export async function ask({ question, mode }, emit) {
  const context = await contextFor(question)
  emit({ type: 'context', used: context.used, method: context.method })

  if (mode === 'deep') {
    if (!isReady()) {
      return answerLocally(question, context, emit, poolSnapshot().error || 'pool not ready')
    }
    const host = poolSnapshot().host
    emit({ type: 'meta', where: 'pool', label: poolLabel(host.members.map((m) => m.name), host.model.label) })
    try {
      const result = await poolComplete(buildMessages(context, question, 'deep'), (text) => emit({ type: 'token', text }))
      emit({ type: 'done', tokensPerSecond: result.tokensPerSecond, firstTokenMs: result.firstTokenMs, ms: result.ms, label: poolLabel(result.names ?? host.members.map((m) => m.name), result.model) })
      return
    } catch (error) {
      markDown(error.message)
      emit({ type: 'reset' }) // discard any partial pool answer before the local one streams in
      return answerLocally(question, context, emit, error.message)
    }
  }
  return answerLocally(question, context, emit, null)
}

async function answerLocally(question, context, emit, fallbackReason) {
  emit({ type: 'meta', where: 'local', label: `This laptop · ${localModelLabel}`, fallback: fallbackReason })
  // A fallback answers a Deep question, so keep the Deep style even on the small model.
  const mode = fallbackReason ? 'deep' : 'quick'
  const started = Date.now()
  let firstTokenMs = null
  const result = await localComplete(buildMessages(context, question, mode), (text) => {
    firstTokenMs ??= Date.now() - started
    emit({ type: 'token', text })
  })
  emit({ type: 'done', tokensPerSecond: result.tokensPerSecond, firstTokenMs, ms: result.ms })
}
