// Quick → this laptop's QVAC model. Deep → the pool, falling back to the QVAC model if the pool
// is down, errors, or is too slow. Emits a small event stream the UI renders as it arrives.
import { localComplete, localModelLabel } from './qvac.js'
import { poolComplete, isReady, markDown, poolSnapshot } from './pool.js'

const SYSTEM = {
  quick: 'You are a helpful assistant running on a small on-device model. Answer briefly and clearly.',
  deep: 'You are a careful, knowledgeable assistant. Think through multi-step problems step by step, show the key working, and state the final answer clearly. Write maths in plain text (for example: p = 1/6, x^2), not LaTeX. Keep it under 300 words.'
}

const MAX_TURNS = 6
const MAX_TURN_CHARS = 4000

// Both models run with a 4096-token context; keep history to ~2000 tokens (~3 chars per token)
// so the prompt plus a full answer always fits.
const MAX_HISTORY_CHARS = 6000

function buildMessages(history, question, mode) {
  const turns = (Array.isArray(history) ? history : [])
    .filter((t) => t && (t.role === 'user' || t.role === 'assistant') && typeof t.content === 'string' && t.content.trim())
    .slice(-MAX_TURNS)
    .map((t) => ({ role: t.role, content: t.content.slice(0, MAX_TURN_CHARS) }))
  // Drop the oldest turns until the rest fit the budget.
  let total = turns.reduce((n, t) => n + t.content.length, 0)
  while (turns.length && total > MAX_HISTORY_CHARS) total -= turns.shift().content.length
  return [{ role: 'system', content: SYSTEM[mode] }, ...turns, { role: 'user', content: question }]
}

/** "Pool · Laptop 1 + Laptop 2 · Qwen3 30B" for small pools, "Pool · 5 laptops · …" for big ones. */
function poolLabel(names, model) {
  const who = names.length <= 3 ? names.join(' + ') : `${names.length} laptops`
  return `Pool · ${who} · ${model}`
}

/**
 * @param {{question: string, mode: 'quick' | 'deep', history?: {role: string, content: string}[]}} request
 * @param {(event: object) => void} emit
 */
export async function chat({ question, mode, history }, emit) {
  if (mode === 'deep') {
    if (!isReady()) return answerLocally(history, question, emit, poolSnapshot().error || 'pool not ready')
    const host = poolSnapshot().host
    const names = host.members.map((m) => m.name)
    emit({ type: 'meta', where: 'pool', label: poolLabel(names, host.model.label) })
    try {
      const result = await poolComplete(buildMessages(history, question, 'deep'), (text) => emit({ type: 'token', text }))
      emit({ type: 'done', tokensPerSecond: result.tokensPerSecond, firstTokenMs: result.firstTokenMs, ms: result.ms, label: poolLabel(result.names ?? names, result.model) })
      return
    } catch (error) {
      markDown(error.message)
      emit({ type: 'reset' }) // discard any partial pool answer before the local one streams in
      return answerLocally(history, question, emit, error.message)
    }
  }
  return answerLocally(history, question, emit, null)
}

async function answerLocally(history, question, emit, fallbackReason) {
  emit({ type: 'meta', where: 'local', label: `This laptop · QVAC · ${localModelLabel}`, ...(fallbackReason ? { fallback: fallbackReason } : {}) })
  // A fallback answers a Deep question, so keep the Deep instructions even on the small model.
  const result = await localComplete(buildMessages(history, question, fallbackReason ? 'deep' : 'quick'), (text) => emit({ type: 'token', text }))
  emit({ type: 'done', tokensPerSecond: result.tokensPerSecond, firstTokenMs: result.firstTokenMs, ms: result.ms })
}
