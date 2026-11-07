// Pool host (laptop A). Finds worker laptops on the Hyperswarm topic, loads the big model
// split layer-by-layer across this laptop's GPU and theirs (QVAC / llama.cpp RPC backend),
// and serves an OpenAI-compatible chat endpoint plus /pool/status.
// Run under scripts/start_pool.sh, which restarts it (and so re-discovers and re-splits)
// whenever a worker drops out.
import net from 'node:net'
import os from 'node:os'
import express from 'express'
import { discoverRpcServers, getRpcDeviceMap, loadModel, completion, close } from '@qvac/sdk'
import { loadPoolConfig } from './poolConfig.js'
import { poolModel } from './models.js'

const EXIT_RESTART = 75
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
  hostRamGB: round(os.totalmem() / GB)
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

function probe(url, timeoutMs = 1200) {
  const { host, port } = endpointOf(url)
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const done = (ok) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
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

async function discoverWorkers() {
  if (config.servers.length) {
    // Static fallback (no Hyperswarm): one device per server assumed.
    return config.servers.map((url) => ({ url, rdmaAvailable: false, devices: [{ index: 0, freeMemory: 0, totalMemory: 0 }] }))
  }
  for (let attempt = 1; ; attempt++) {
    setState('discovering', `Looking for workers on topic "${config.topic}" (attempt ${attempt}, need ${config.minWorkers})`)
    const found = await discoverRpcServers({ topic: config.topic, timeoutMs: config.discoveryTimeoutMs })
    const alive = []
    for (const candidate of found) if (await probe(candidate.url)) alive.push(candidate)
    alive.sort((a, b) => a.url.localeCompare(b.url))
    status.members = describeMembers(alive, null)
    if (alive.length >= config.minWorkers) return alive
  }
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
  getRpcDeviceMap(workers).forEach((device) => {
    members.push({
      name: config.workerNames[device.url] || `Worker ${device.url.replace(/:\d+$/, '')}`,
      role: 'worker',
      url: device.url,
      device: device.alias,
      totalMemoryGB: round(device.totalMemory / GB),
      freeMemoryGB: round(device.freeMemory / GB),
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
  const deviceMap = getRpcDeviceMap(workers)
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
      ctx_size: config.ctxSize
    }
  })
  status.readySince = Date.now()
  setState('ready', `${model.label} split across ${status.members.length} laptops (loaded in ${((Date.now() - started) / 1000).toFixed(0)} s)`)
}

function watchWorkers() {
  setInterval(async () => {
    for (const member of status.members) {
      if (member.role !== 'worker') continue
      member.online = await probe(member.url)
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
    req.on('close', () => (aborted = true))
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
        for await (const event of run.events) {
          if (event.type !== 'contentDelta' || aborted) continue
          firstTokenMs ??= Date.now() - started
          tokens++
          if (stream) res.write(chunk({ content: event.text }))
        }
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

  app.listen(config.hostPort, '0.0.0.0', () => console.log(`[pool] OpenAI-compatible endpoint on http://0.0.0.0:${config.hostPort}/v1/chat/completions`))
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
