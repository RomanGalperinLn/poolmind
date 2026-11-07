// Pool host (laptop A). Finds worker laptops on the Hyperswarm topic, loads the big model
// split layer-by-layer across this laptop's GPU and theirs (QVAC / llama.cpp RPC backend),
// and serves an OpenAI-compatible chat endpoint plus /pool/status.
// Run under scripts/start_pool.sh, which restarts it (and so re-discovers and re-splits)
// whenever a worker drops out.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import { discoverRpcServers, getRpcDeviceMap, loadModel, completion, close } from '@qvac/sdk'
import { loadPoolConfig } from './poolConfig.js'
import { poolModel } from './models.js'

const EXIT_RESTART = 75
const STALL_MS = Number(process.env.POOL_STALL_MS || 30000)

function stalled() {
  setState('down', `No tokens for ${STALL_MS / 1000} s — a worker probably dropped; restarting`)
  process.exit(EXIT_RESTART)
}
const config = loadPoolConfig()
const model = poolModel()
const GB = 1024 ** 3

const status = {
  state: 'starting', // starting | discovering | loading | ready | down
  message: 'Starting',
  model: { key: model.key, label: model.label, sizeGB: round((model.src.expectedSize ?? model.sizeGB * 1e9) / 1e9), nLayers: model.nLayers },
  members: [],
  split: null,
  lastTokensPerSecond: null,
  lastAnswerAt: null,
  answers: 0,
  readySince: null,
  hostRamGB: round(os.totalmem() / GB),
  // How layer activations travel between laptops (shown in the UI).
  transport: process.env.POOL_TRANSPORT || (config.servers.length ? 'LAN TCP' : 'LAN TCP · found via Hyperswarm')
}
let modelId = null

function round(n, digits = 1) {
  return Math.round(n * 10 ** digits) / 10 ** digits
}

function setState(state, message) {
  status.state = state
  status.message = message
  console.log(`[pool] ${state}: ${message}`)
}

/** host:port from a server url such as "192.168.1.5:50052" or "tcp://192.168.1.5:50052". */
function endpointOf(url) {
  const bare = url.replace(/^[a-z]+:\/\//, '')
  const i = bare.lastIndexOf(':')
  return { host: bare.slice(0, i), port: Number(bare.slice(i + 1)) }
}

/**
 * Worker liveness via its heartbeat on RPC port + 1. (Probing the RPC port itself does not work:
 * the server serves one client at a time, so probes pile up in its backlog while we are connected.)
 * @returns {Promise<{name: string, totalMemory: number} | null>}
 */
async function heartbeat(url, timeoutMs = 1500) {
  const { host, port } = endpointOf(url)
  try {
    const res = await fetch(`http://${host}:${port + 1}/health`, { signal: AbortSignal.timeout(timeoutMs) })
    return res.ok ? await res.json() : null
  } catch {
    return null
  }
}

/**
 * Which layers each device holds, mirroring llama.cpp's layer split: n_layer blocks plus the
 * output layer are assigned by cumulative tensor-split fraction (upper_bound on il / (n_layer + 1)).
 */
export function layerRanges(nLayers, weights) {
  const total = weights.reduce((a, b) => a + b, 0)
  const cumulative = []
  let acc = 0
  for (const w of weights) cumulative.push((acc += w / total))
  const ranges = weights.map(() => ({ first: null, last: null, output: false }))
  for (let il = 0; il <= nLayers; il++) {
    const x = il / (nLayers + 1)
    let d = cumulative.findIndex((c) => c > x)
    if (d === -1) d = weights.length - 1
    if (il === nLayers) ranges[d].output = true
    else {
      ranges[d].first ??= il
      ranges[d].last = il
    }
  }
  return ranges
}

const workerInfo = new Map() // rpc url -> heartbeat payload

// Workers from the last successful pool, kept across host restarts so the UI can show
// "Laptop C · offline" instead of silently forgetting it.
const knownFile = path.join(os.tmpdir(), `poolmind-known-workers-${config.hostPort}.json`)
function loadKnownWorkers() {
  try {
    return JSON.parse(fs.readFileSync(knownFile, 'utf8'))
  } catch {
    return []
  }
}
function saveKnownWorkers(members) {
  const workers = members.filter((m) => m.role === 'worker').map(({ name, url }) => ({ name, url }))
  fs.writeFileSync(knownFile, JSON.stringify(workers))
}

async function discoverWorkers() {
  const known = loadKnownWorkers()
  for (let attempt = 1; ; attempt++) {
    let found
    if (config.servers.length) {
      // Static list (no Hyperswarm discovery): one device per server assumed.
      found = config.servers.map((url) => ({ url, static: true, rdmaAvailable: false, devices: [{ index: 0, freeMemory: 0, totalMemory: 0 }] }))
    } else {
      if (attempt === 1) setState('discovering', `Looking for worker laptops on the Hyperswarm topic`)
      found = await discoverRpcServers({ topic: config.topic, timeoutMs: config.discoveryTimeoutMs })
    }
    const alive = []
    for (const candidate of found) {
      const info = await heartbeat(candidate.url)
      if (!info) continue
      workerInfo.set(candidate.url, info)
      alive.push(candidate)
    }
    alive.sort((a, b) => a.url.localeCompare(b.url))
    const missing = known.filter((k) => !alive.some((a) => a.url === k.url))
    status.members = [
      ...describeMembers(alive, null),
      ...missing.map((k) => ({ name: k.name, role: 'worker', url: k.url, device: '—', totalMemoryGB: null, freeMemoryGB: null, online: false }))
    ]
    if (alive.length >= config.minWorkers) return alive
    const waitingFor = missing.length ? ` — waiting for ${missing.map((m) => m.name).join(', ')}` : ''
    setState('discovering', `Waiting for laptops: ${alive.length} of ${config.minWorkers} workers online${waitingFor}`)
    if (config.servers.length) await new Promise((r) => setTimeout(r, 2000))
  }
}

/**
 * Remote devices to put layers on. Discovery lists every device a worker exposes; skip ones that
 * report no memory (e.g. a CPU "BLAS" device, which aborts on ops like RMS_NORM).
 * Statically listed workers have no inventory and are assumed to expose exactly one GPU.
 */
function usableDevices(workers) {
  return getRpcDeviceMap(workers).filter((d) => d.totalMemory > 0 || workers.find((w) => w.url === d.url)?.static)
}

function describeMembers(workers, weights) {
  const members = []
  if (config.hostDevice !== 'none') {
    members.push({
      name: `${config.hostName} (host)`,
      role: 'host',
      url: `localhost`,
      device: config.hostDevice,
      totalMemoryGB: round(os.totalmem() / GB),
      freeMemoryGB: null,
      online: true
    })
  }
  usableDevices(workers).forEach((device) => {
    const info = workerInfo.get(device.url)
    members.push({
      name: config.workerNames[device.url] || info?.name || `Worker ${device.url}`,
      role: 'worker',
      url: device.url,
      device: device.alias,
      // Discovery reports GPU memory per device; the static list only has the heartbeat's system RAM.
      totalMemoryGB: round((device.totalMemory || info?.totalMemory || 0) / GB),
      freeMemoryGB: device.freeMemory ? round(device.freeMemory / GB) : null,
      online: true
    })
  })
  if (weights) {
    const ranges = layerRanges(model.nLayers, weights)
    members.forEach((m, i) => Object.assign(m, ranges[i], { weight: weights[i] }))
  }
  return members
}

async function loadPool(workers) {
  const deviceMap = usableDevices(workers)
  const devices = [...(config.hostDevice === 'none' ? [] : [config.hostDevice]), ...deviceMap.map((d) => d.alias)]
  const weights = Array.isArray(config.split) && config.split.length === devices.length ? config.split : devices.map(() => 1)
  status.members = describeMembers(workers, weights)
  status.split = { devices, weights }
  setState('loading', `Loading ${model.label} across ${status.members.length} laptops`)
  const started = Date.now()
  modelId = await loadModel({
    modelSrc: model.src,
    modelConfig: {
      device: 'gpu',
      'rpc-servers': workers.map((w) => w.url).join(','),
      devices: devices.join(','),
      'split-mode': 'layer',
      'tensor-split': weights.join(','),
      gpu_layers: 999,
      ctx_size: config.ctxSize,
      predict: 900 // cap answer length so one question cannot hold the shared pool for minutes
    }
  })
  status.readySince = Date.now()
  saveKnownWorkers(status.members)
  setState('ready', `${model.label} split across ${status.members.length} laptops (loaded in ${((Date.now() - started) / 1000).toFixed(0)} s)`)
}

function watchWorkers() {
  setInterval(async () => {
    for (const member of status.members) {
      if (member.role !== 'worker') continue
      member.online = Boolean(await heartbeat(member.url))
    }
    const lost = status.members.filter((m) => !m.online)
    if (status.state === 'ready' && lost.length) {
      setState('down', `Lost ${lost.map((m) => m.name).join(', ')} — restarting pool with the remaining laptops`)
      setTimeout(() => process.exit(EXIT_RESTART), 1500)
    }
  }, 2000).unref()
}

// One generation at a time: the pipeline is shared by every client laptop.
let queue = Promise.resolve()
function runSerial(task) {
  const next = queue.catch(() => {}).then(task)
  queue = next
  return next
}

function startHttp() {
  const app = express()
  app.use(express.json({ limit: '2mb' }))
  app.use((_req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*')
    next()
  })

  app.get('/pool/status', (_req, res) => res.json(status))
  app.get('/v1/models', (_req, res) => res.json({ object: 'list', data: [{ id: model.key, object: 'model', owned_by: 'poolmind' }] }))

  app.post('/v1/chat/completions', async (req, res) => {
    if (status.state !== 'ready') return res.status(503).json({ error: { message: `Pool not ready: ${status.message}` } })
    const messages = req.body?.messages
    if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: { message: 'messages required' } })
    const stream = req.body.stream === true
    const id = `chatcmpl-${Date.now()}`
    const chunk = (delta, extra = {}) =>
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: model.key, choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`

    let aborted = false
    res.on('close', () => (aborted = !res.writableFinished))
    if (stream) {
      res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
      res.flushHeaders()
    }

    try {
      const result = await runSerial(async () => {
        const started = Date.now()
        let firstTokenMs = null
        let tokens = 0
        const history = messages.map((m) => ({ role: m.role, content: String(m.content) }))
        // Qwen3 thinks by default; skip it for interactive answers.
        if (model.key.startsWith('qwen3')) history.unshift({ role: 'system', content: '/no_think' })
        const run = completion({ modelId, history, stream: true, captureThinking: true })
        // A worker that vanishes mid-answer can leave the RPC pipeline blocked rather than erroring.
        // If nothing arrives for STALL_MS, restart the host; the client app falls back to local.
        let watchdog = setTimeout(stalled, STALL_MS)
        for await (const event of run.events) {
          clearTimeout(watchdog)
          watchdog = setTimeout(stalled, STALL_MS)
          if (event.type !== 'contentDelta' || aborted) continue
          firstTokenMs ??= Date.now() - started
          tokens++
          if (stream) res.write(chunk({ content: event.text }))
        }
        clearTimeout(watchdog)
        const final = await run.final
        const seconds = (Date.now() - started) / 1000
        return {
          text: final.contentText,
          tokensPerSecond: final.stats?.tokensPerSecond ?? tokens / seconds,
          firstTokenMs,
          ms: Date.now() - started
        }
      })
      status.lastTokensPerSecond = round(result.tokensPerSecond)
      status.lastAnswerAt = Date.now()
      status.answers++
      const poolmind = { tokens_per_second: result.tokensPerSecond, first_token_ms: result.firstTokenMs, laptops: status.members.length, model: model.label }
      if (stream) {
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: model.key, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], poolmind })}\n\n`)
        res.end('data: [DONE]\n\n')
      } else {
        res.json({ id, object: 'chat.completion', model: model.key, choices: [{ index: 0, message: { role: 'assistant', content: result.text }, finish_reason: 'stop' }], poolmind })
      }
    } catch (error) {
      console.error('[pool] generation failed:', error)
      setState('down', `Generation failed: ${error.message}`)
      if (stream) res.end(`data: ${JSON.stringify({ error: { message: error.message } })}\n\n`)
      else res.status(500).json({ error: { message: error.message } })
      setTimeout(() => process.exit(EXIT_RESTART), 500)
    }
  })

  // Other laptops' apps call this over the hotspot; POOL_BIND=127.0.0.1 keeps it local-only.
  const bind = process.env.POOL_BIND || '0.0.0.0'
  app.listen(config.hostPort, bind, () => console.log(`[pool] OpenAI-compatible endpoint on http://${bind}:${config.hostPort}/v1/chat/completions`))
}

async function main() {
  startHttp()
  try {
    const workers = await discoverWorkers()
    await loadPool(workers)
    watchWorkers()
  } catch (error) {
    console.error('[pool] failed:', error)
    setState('down', error.message)
    setTimeout(() => process.exit(EXIT_RESTART), 3000)
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await close().catch(() => {})
    process.exit(0)
  })
}

main()
