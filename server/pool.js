// Client side of the pool, used by every laptop's app: polls the pool host's status and
// streams Deep answers from its OpenAI-compatible endpoint, with hard timeouts.
import { loadPoolConfig } from './poolConfig.js'

const { poolUrl } = loadPoolConfig()
const POLL_MS = 2000
const FIRST_TOKEN_MS = Number(process.env.POOL_FIRST_TOKEN_MS || 15000)
const TOTAL_MS = Number(process.env.POOL_TOTAL_MS || 90000)

const health = { url: poolUrl, reachable: false, host: null, checkedAt: null, error: 'not checked yet', downSince: null }

export function poolSnapshot() {
  return { ...health, ready: isReady() }
}

export function isReady() {
  return health.reachable && health.host?.state === 'ready'
}

export function markDown(reason) {
  health.reachable = false
  health.error = reason
  health.downSince ??= Date.now()
}

async function poll() {
  try {
    const res = await fetch(`${poolUrl}/pool/status`, { signal: AbortSignal.timeout(1500) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    health.host = await res.json()
    health.reachable = true
    health.error = health.host.state === 'ready' ? null : health.host.message
    if (health.host.state === 'ready') health.downSince = null
    else health.downSince ??= Date.now()
  } catch (error) {
    markDown(error.name === 'TimeoutError' ? 'Pool host not responding' : `Pool host unreachable (${error.cause?.code || error.message})`)
  }
  health.checkedAt = Date.now()
}

export function startPolling() {
  poll()
  setInterval(poll, POLL_MS).unref()
}

/**
 * Stream a chat completion from the pool.
 * @param {{role: string, content: string}[]} messages
 * @param {(text: string) => void} onToken
 */
export async function poolComplete(messages, onToken) {
  const controller = new AbortController()
  let firstTokenTimer = setTimeout(() => controller.abort(new Error(`no first token within ${FIRST_TOKEN_MS / 1000} s`)), FIRST_TOKEN_MS)
  const totalTimer = setTimeout(() => controller.abort(new Error(`answer took longer than ${TOTAL_MS / 1000} s`)), TOTAL_MS)
  const started = Date.now()
  let text = ''
  let tokens = 0
  let firstTokenMs = null
  let meta = null
  try {
    const res = await fetch(`${poolUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'pool', stream: true, messages }),
      signal: controller.signal
    })
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.error?.message || `HTTP ${res.status}`)
    const decoder = new TextDecoder()
    let buffer = ''
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true })
      let newline
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line.startsWith('data: ') || line === 'data: [DONE]') continue
        const data = JSON.parse(line.slice(6))
        if (data.error) throw new Error(data.error.message)
        if (data.poolmind) meta = data.poolmind
        let piece = data.choices?.[0]?.delta?.content
        if (!piece) continue
        if (!text) piece = piece.replace(/^\s+/, '') // Qwen3 emits blank lines where thinking was skipped
        if (!piece) continue
        if (firstTokenTimer) {
          clearTimeout(firstTokenTimer)
          firstTokenTimer = null
          firstTokenMs = Date.now() - started
        }
        tokens++
        text += piece
        onToken(piece)
      }
    }
    if (!meta) throw new Error('pool stream ended early')
    return {
      text,
      tokensPerSecond: meta.tokens_per_second ?? tokens / ((Date.now() - started) / 1000),
      firstTokenMs: firstTokenMs ?? meta.first_token_ms,
      laptops: meta.laptops,
      model: meta.model,
      ms: Date.now() - started
    }
  } catch (error) {
    const reason = controller.signal.aborted ? controller.signal.reason?.message || 'timed out' : error.message
    throw Object.assign(new Error(reason), { partial: text })
  } finally {
    clearTimeout(firstTokenTimer)
    clearTimeout(totalTimer)
  }
}
