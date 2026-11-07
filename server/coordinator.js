// Pool host (laptop A). Finds worker laptops on the Hyperswarm topic, loads the big model
// split layer-by-layer across this laptop's GPU and theirs (QVAC / llama.cpp RPC backend),
// and serves an OpenAI-compatible chat endpoint plus /pool/status.
// Run under scripts/start_pool.sh, which restarts it (and so re-discovers and re-splits)
// whenever a worker drops out.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import { discoverRpcServers, getRpcDeviceMap, loadModel, completion, cancel, close, subscribeServerLogs, VERBOSITY } from '@qvac/sdk'
import { loadPoolConfig, apiToken, isPrivateIPv4, usingPlaceholderTopic } from './poolConfig.js'
import { poolModel } from './models.js'

const EXIT_RESTART = 75
const STALL_MS = Number(process.env.POOL_STALL_MS || 30000)
const LOAD_TIMEOUT_MS = Number(process.env.POOL_LOAD_TIMEOUT_MS || 10 * 60 * 1000)
const MISSES_BEFORE_LOST = 3
const MAX_PROMPT_CHARS = 24000

/**
 * Exit so start_pool.sh restarts us. Kill our QVAC worker process hard first: one stuck talking to a
 * vanished laptop survives the SDK's SIGTERM and keeps the other workers' single RPC connection,
 * so the next host's model load would hang.
 */
function killChildren() {
  if (process.platform === 'win32') return // pool host runs on the Mac; no pgrep on Windows
  try {
    const children = execFileSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).split('\n').filter(Boolean)
    for (const pid of children) process.kill(Number(pid), 'SIGKILL')
  } catch {
    // pgrep exits 1 when there are no children
  }
}

function restart() {
  killChildren()
  process.exit(EXIT_RESTART)
}

function stalled() {
  setState('down', `No tokens for ${STALL_MS / 1000} s — a worker probably dropped; restarting`)
  restart()
}
const config = loadPoolConfig()
const model = poolModel()
const GB = 1024 ** 3

const status = {
  state: 'starting', // starting | discovering | loading | ready | down
  message: 'Starting',
  model: { key: model.key, label: model.label, sizeGB: round((model.src?.expectedSize ?? model.sizeGB * 1e9) / 1e9), nLayers: model.nLayers },
  members: [],
  split: null,
  lastTokensPerSecond: null,
  lastFirstTokenMs: null,
  // 'log' once layer counts and slice memory have been read from the engine's load log.
  layerSource: 'split',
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
  const changed = status.state !== state || status.message !== message
  status.state = state
  status.message = message
  if (changed) console.log(`[pool] ${state}: ${message}`)
}

/**
 * Memory this laptop can give the model. On Apple Silicon the GPU may only wire part of unified
 * memory by default (about 2/3 up to 32 GB, 3/4 above; raise with `sudo sysctl iogpu.wired_limit_mb`).
 */
function hostUsable() {
  const ram = os.totalmem() / GB
  if (process.platform === 'darwin') return { usableGB: round(ram * (ram <= 32 ? 2 / 3 : 3 / 4)), usableNote: 'macOS default GPU budget' }
  return { usableGB: round(ram), usableNote: 'RAM' }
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
async function heartbeat(url, timeoutMs = 2500) {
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
function layerRanges(nLayers, weights) {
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
      // Anyone can announce on a topic, so only accept workers on private addresses.
      found = (await discoverRpcServers({ topic: config.topic, timeoutMs: config.discoveryTimeoutMs })).filter((c) => {
        const ok = isPrivateIPv4(endpointOf(c.url).host)
        if (!ok) console.warn(`[pool] ignoring announced worker on non-private address ${c.url}`)
        return ok
      })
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
      name: config.hostName,
      role: 'host',
      url: `localhost`,
      device: config.hostDevice,
      backendDevice: config.hostDevice,
      totalMemoryGB: round(os.totalmem() / GB),
      freeMemoryGB: null,
      ...hostUsable(),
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
      backendDevice: info?.device ?? null, // the worker's own ggml device (MTL0 / CUDA0 / CPU), from its heartbeat
      // Discovery reports GPU memory per device; the static list only has the heartbeat's system RAM.
      totalMemoryGB: round((device.totalMemory || info?.totalMemory || 0) / GB),
      freeMemoryGB: device.freeMemory ? round(device.freeMemory / GB) : null,
      // Discovery reports the device's own memory (GPU, or RAM for a CPU device); a static/tunnelled
      // worker only reports system RAM through its heartbeat.
      usableGB: device.freeMemory ? round(device.freeMemory / GB) : info?.totalMemory ? round(info.totalMemory / GB) : null,
      usableNote: device.freeMemory ? `${device.alias} free memory` : 'RAM',
      online: true
    })
  })
  if (weights) {
    const ranges = layerRanges(model.nLayers, weights)
    const total = weights.reduce((a, b) => a + b, 0)
    members.forEach((m, i) =>
      Object.assign(m, ranges[i], { weight: weights[i], sliceGB: round((status.model.sizeGB * weights[i]) / total), sliceSource: 'split' })
    )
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
  const loadTimer = setTimeout(() => {
    setState('down', `Model load took longer than ${LOAD_TIMEOUT_MS / 60000} min — restarting`)
    restart()
  }, LOAD_TIMEOUT_MS)
  const buffers = captureLoadLog()
  modelId = await loadModel({
    modelSrc: model.src,
    // Needed when src is a URL or file path rather than a registry constant.
    ...(typeof model.src === 'string' ? { modelType: 'llamacpp-completion' } : {}),
    modelConfig: {
      device: 'gpu',
      'rpc-servers': workers.map((w) => w.url).join(','),
      devices: devices.join(','),
      'split-mode': 'layer',
      'tensor-split': weights.join(','),
      gpu_layers: 999,
      ctx_size: config.ctxSize,
      verbosity: VERBOSITY.INFO, // the per-device buffer lines that feed the layer map are INFO-level
      predict: 700 // cap answer length so one question cannot hold the shared pool for minutes
    }
  })
  clearTimeout(loadTimer)
  await new Promise((r) => setTimeout(r, 500)) // let the last log lines arrive
  applyLoadLog(buffers.stop(), devices)
  status.readySince = Date.now()
  try {
    saveKnownWorkers(status.members)
  } catch (error) {
    console.warn('[pool] could not save known workers:', error.message)
  }
  setState('ready', `${model.label} split across ${status.members.length} laptops (loaded in ${((Date.now() - started) / 1000).toFixed(0)} s)`)
}

/** Heartbeat every worker; a worker is lost after MISSES_BEFORE_LOST misses in a row. Runs during loading too. */
/**
 * Collect the engine's per-device buffer lines during a load, e.g.
 *   "MTL0_Mapped model buffer size = 599.18 MiB", "RPC0[10.0.0.5:50052] KV buffer size = 8.50 MiB",
 *   "MTL0 compute buffer size = 116.05 MiB", "CPU_Mapped model buffer size = 205.49 MiB".
 * @returns {{stop(): Map<string, {model: number, kv: number, compute: number}>}}
 */
function captureLoadLog() {
  const perDevice = new Map()
  const re = /\b([A-Za-z]+\d*)(?:_Mapped)?(?:\[[^\]]*\])?\s+(model|KV|compute|output) buffer size =\s+([\d.]+) MiB/
  let unsubscribe = () => {}
  try {
    unsubscribe = subscribeServerLogs((log) => {
      const m = re.exec(String(log.message))
      if (!m) return
      const entry = perDevice.get(m[1]) ?? { model: 0, kv: 0, compute: 0 }
      const kind = m[2] === 'KV' ? 'kv' : m[2] === 'output' ? 'compute' : m[2]
      entry[kind] += Number(m[3])
      perDevice.set(m[1], entry)
    })
  } catch (error) {
    console.warn('[pool] cannot read engine logs; layer map stays computed from the split:', error.message)
  }
  return {
    stop() {
      try {
        unsubscribe?.()
      } catch {}
      return perDevice
    }
  }
}

/**
 * Replace the split-based estimates with what the engine reported. The KV cache is allocated per
 * layer, so each device's share of it gives its layer count; buffers give the memory its slice uses.
 */
function applyLoadLog(perDevice, devices) {
  if (!perDevice.size) return
  const MiB = 1024 * 1024
  const deviceOf = (member) => (member.role === 'host' ? config.hostDevice : member.device)
  for (const member of status.members) {
    const entry = perDevice.get(deviceOf(member))
    if (!entry) continue
    // The host also holds the CPU-side buffers (token embeddings, output staging).
    const cpu = member.role === 'host' ? perDevice.get('CPU') : null
    const mib = entry.model + entry.kv + entry.compute + (cpu ? cpu.model + cpu.kv + cpu.compute : 0)
    member.sliceGB = round((mib * MiB) / GB, 2)
    member.sliceSource = 'log'
  }
  const kv = devices.map((d) => perDevice.get(d)?.kv ?? 0)
  const kvTotal = kv.reduce((a, b) => a + b, 0)
  if (kvTotal > 0 && kv.every((k) => k > 0)) {
    const counts = kv.map((k) => Math.round((model.nLayers * k) / kvTotal))
    if (counts.reduce((a, b) => a + b, 0) === model.nLayers) {
      let next = 0
      counts.forEach((count, i) => {
        const member = status.members[i]
        Object.assign(member, { first: next, last: next + count - 1, output: i === counts.length - 1 })
        next += count
      })
      status.layerSource = 'log'
      console.log(`[pool] layer map from engine log: ${status.members.map((m) => `${m.name} ${m.first}–${m.last}`).join(', ')}`)
    }
  }
}

function watchWorkers() {
  const misses = new Map()
  let running = false
  setInterval(async () => {
    if (running) return // a slow tick (e.g. over the tunnel) must not overlap the next one
    running = true
    try {
      await Promise.all(
        status.members
          .filter((m) => m.role === 'worker')
          .map(async (member) => {
            const ok = Boolean(await heartbeat(member.url))
            misses.set(member.url, ok ? 0 : (misses.get(member.url) ?? 0) + 1)
            member.online = misses.get(member.url) < MISSES_BEFORE_LOST
          })
      )
      const lost = status.members.filter((m) => !m.online)
      if ((status.state === 'ready' || status.state === 'loading') && lost.length) {
        setState('down', `Lost ${lost.map((m) => m.name).join(', ')} — restarting the pool host`)
        setTimeout(() => restart(), 1500)
      }
    } finally {
      running = false
    }
  }, 2000).unref()
}

/** @returns {string | null} error message, or null when the messages are usable */
function validateMessages(messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > 50) return 'messages must be a non-empty array'
  let chars = 0
  for (const m of messages) {
    if (!m || typeof m !== 'object' || !['system', 'user', 'assistant'].includes(m.role) || typeof m.content !== 'string') {
      return 'each message needs a role (system/user/assistant) and string content'
    }
    chars += m.content.length
  }
  return chars > MAX_PROMPT_CHARS ? `prompt too long (${chars} > ${MAX_PROMPT_CHARS} chars)` : null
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
  // With POOL_SECRET set, only laptops that know it can use or inspect the pool.
  const token = apiToken()
  if (!token) console.warn('[pool] ⚠ POOL_SECRET not set: anyone on this network can use the pool endpoint')
  app.use((req, res, next) => {
    if (token && req.get('authorization') !== `Bearer ${token}`) return res.status(401).json({ error: { message: 'missing or wrong pool token (check POOL_SECRET)' } })
    next()
  })
  app.use(express.json({ limit: '2mb' })) // after the token check: strangers get a 401, not a parse error

  app.get('/pool/status', (_req, res) => res.json(status))
  app.get('/v1/models', (_req, res) => res.json({ object: 'list', data: [{ id: model.key, object: 'model', owned_by: 'poolmind' }] }))

  app.post('/v1/chat/completions', async (req, res) => {
    if (status.state !== 'ready') return res.status(503).json({ error: { message: `Pool not ready: ${status.message}` } })
    const messages = req.body?.messages
    const invalid = validateMessages(messages)
    if (invalid) return res.status(400).json({ error: { message: invalid } })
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
        if (aborted) return null // the client gave up while queued; don't spend the pool on it
        const started = Date.now()
        let firstTokenMs = null
        let tokens = 0
        const history = messages.map((m) => ({ role: m.role, content: m.content }))
        // Qwen3 thinks by default; skip it for interactive answers.
        if (model.noThink) history.unshift({ role: 'system', content: '/no_think' })
        const run = completion({ modelId, history, stream: true, captureThinking: true })
        const stopIfGone = () => aborted && cancel({ requestId: run.requestId }).catch(() => {})
        res.on('close', stopIfGone)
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
        res.off('close', stopIfGone)
        if (aborted) return null
        const final = await run.final
        const seconds = (Date.now() - started) / 1000
        return {
          text: final.contentText,
          tokensPerSecond: final.stats?.tokensPerSecond ?? tokens / seconds,
          firstTokenMs,
          ms: Date.now() - started
        }
      })
      if (!result) return // client disconnected; nothing to send
      status.lastTokensPerSecond = round(result.tokensPerSecond)
      status.lastFirstTokenMs = result.firstTokenMs
      status.lastAnswerAt = Date.now()
      status.answers++
      const poolmind = { tokens_per_second: result.tokensPerSecond, first_token_ms: result.firstTokenMs, laptops: status.members.length, names: status.members.map((m) => m.name), model: model.label }
      if (stream) {
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: model.key, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], poolmind })}\n\n`)
        res.end('data: [DONE]\n\n')
      } else {
        res.json({ id, object: 'chat.completion', model: model.key, choices: [{ index: 0, message: { role: 'assistant', content: result.text }, finish_reason: 'stop' }], poolmind })
      }
    } catch (error) {
      if (error?.name === 'InferenceCancelledError') return
      console.error('[pool] generation failed:', error)
      if (stream) res.end(`data: ${JSON.stringify({ error: { message: error.message } })}\n\n`)
      else res.status(500).json({ error: { message: error.message } })
      // A dead QVAC worker or broken RPC link means the loaded model is unusable: restart and reload.
      // Anything else (e.g. a prompt that does not fit the context) leaves the pool healthy.
      if (/worker|rpc|crash|abort|connection|socket/i.test(`${error?.name} ${error?.message}`)) {
        setState('down', `Generation failed: ${error.message}`)
        setTimeout(() => restart(), 500)
      }
    }
  })

  // Other laptops' apps call this over the hotspot; POOL_BIND=127.0.0.1 keeps it local-only.
  const bind = process.env.POOL_BIND || '0.0.0.0'
  app.listen(config.hostPort, bind, (error) => {
    // Express 5 reports listen errors (e.g. port in use) here instead of throwing.
    if (error) {
      console.error(`✖ Cannot listen on ${bind}:${config.hostPort} (${error.code}) — is another pool host running?`)
      process.exit(1)
    }
    console.log(`[pool] OpenAI-compatible endpoint on http://${bind}:${config.hostPort}/v1/chat/completions`)
  })
}

async function main() {
  if (!config.servers.length && usingPlaceholderTopic(config)) {
    console.error('✖ Refusing to discover workers on the example topic: anyone could join it. Set POOL_SECRET or a unique "topic" in config/pool.json.')
    process.exit(1)
  }
  startHttp()
  try {
    const workers = await discoverWorkers()
    watchWorkers()
    await loadPool(workers)
  } catch (error) {
    console.error('[pool] failed:', error)
    setState('down', error.message)
    setTimeout(() => restart(), 3000)
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await Promise.race([close().catch(() => {}), new Promise((r) => setTimeout(r, 3000))])
    killChildren() // a QVAC worker stuck on a vanished laptop can ignore close()
    process.exit(0)
  })
}

main()
