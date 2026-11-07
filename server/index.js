// PoolMind app (runs on every laptop): chat UI, pool dashboard API, Quick/Deep router.
// Deep answers come from the pool coordinator (server/coordinator.js on the MacBook);
// Quick answers and the fallback come from this laptop's QVAC model.
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { close } from '@qvac/sdk'
import { initLocalModel, localState } from './qvac.js'
import { startPolling, poolSnapshot } from './pool.js'
import { chat } from './router.js'

const PORT = Number(process.env.PORT || 3000)
const HOST = process.env.HOST || '127.0.0.1'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const app = express()
// Block other websites open in the same browser from driving this API (CSRF / DNS rebinding).
app.use((req, res, next) => {
  const hostOk = HOST !== '127.0.0.1' || /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.get('host') || '')
  const origin = req.get('origin')
  const originOk = !origin || origin === `http://${req.get('host')}`
  if (!hostOk || (req.method !== 'GET' && !originOk)) return res.status(403).json({ error: 'forbidden origin' })
  next()
})
app.use(express.json({ limit: '256kb' }))
app.use(express.static(path.join(root, 'web')))

// ---- Internet check for the Offline badge (a bare TCP connect, no data sent) ----------
let internet = null
function checkInternet() {
  const socket = net.connect({ host: '1.1.1.1', port: 443 })
  const done = (up) => {
    internet = up
    socket.destroy()
  }
  socket.setTimeout(1500, () => done(false))
  socket.once('connect', () => done(true))
  socket.once('error', () => done(false))
}
checkInternet()
setInterval(checkInternet, 10000).unref()

// ---- Pool dashboard ------------------------------------------------------------------
const BACKENDS = { MTL: 'Metal', CUDA: 'CUDA', CPU: 'CPU', Vulkan: 'Vulkan' }
function backendOf(device) {
  const prefix = String(device || '').match(/^[A-Za-z]+/)?.[0]
  return BACKENDS[prefix] || '?'
}

function poolPayload() {
  const pool = poolSnapshot()
  const host = pool.host
  const members = (host?.members ?? []).map((m) => ({
    name: m.name,
    role: m.role,
    online: pool.reachable && m.online,
    // backendDevice: the worker's own ggml device (from its heartbeat); device: alias in this load (RPC0…)
    device: m.backendDevice || m.device,
    backend: backendOf(m.backendDevice || m.device),
    first: m.first ?? null,
    last: m.last ?? null,
    output: Boolean(m.output),
    layerCount: (m.first != null ? m.last - m.first + 1 : 0) + (m.output ? 1 : 0),
    sliceGB: m.sliceGB ?? null,
    sliceSource: m.sliceGB != null ? m.sliceSource ?? 'split' : null,
    usableGB: m.usableGB ?? null,
    usableNote: m.usableNote ?? ''
  }))
  return {
    reachable: pool.reachable,
    ready: pool.ready,
    state: pool.reachable ? host?.state ?? 'starting' : 'unreachable',
    message: pool.ready ? host.message : pool.error || host?.message || '',
    error: pool.error,
    transport: host?.transport ?? '',
    model: host?.model ?? null,
    layerSource: host?.layerSource ?? 'split',
    members,
    lastDeep: host?.lastTokensPerSecond != null ? { tokensPerSecond: host.lastTokensPerSecond, firstTokenMs: host.lastFirstTokenMs ?? null, at: host.lastAnswerAt } : null,
    internet,
    local: { ready: localState.state === 'ready', state: localState.state, model: localState.model }
  }
}
app.get('/api/pool', (_req, res) => res.json(poolPayload()))

// ---- Chat ----------------------------------------------------------------------------
app.post('/api/chat', async (req, res) => {
  const question = String(req.body?.question || '').trim().slice(0, 2000) // must fit the 4k local context
  const mode = req.body?.mode === 'quick' ? 'quick' : 'deep'
  if (!question) return res.status(400).json({ error: 'question required' })
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  res.flushHeaders()
  const emit = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`)
  try {
    await chat({ question, mode, history: req.body?.history }, emit)
  } catch (error) {
    console.error('chat failed:', error)
    emit({ type: 'error', message: error.message })
  }
  res.end()
})

// ---- Start ---------------------------------------------------------------------------
app.listen(PORT, HOST, (error) => {
  // Express 5 reports listen errors (e.g. port in use) here instead of throwing.
  if (error) {
    console.error(`✖ Cannot listen on ${HOST}:${PORT} (${error.code}) — is PoolMind already running? Set PORT to use another port.`)
    process.exit(1)
  }
  console.log(`PoolMind on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`)
})
startPolling()
initLocalModel()

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await close().catch(() => {})
    process.exit(0)
  })
}
