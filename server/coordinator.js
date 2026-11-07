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
import { usableMemory } from './devices.js'
import { poolModel } from './models.js'

const EXIT_RESTART = 75
const STALL_MS = Number(process.env.POOL_STALL_MS || 30000)
const FIRST_EVENT_MS = Number(process.env.POOL_FIRST_EVENT_MS || 90000)
const LOAD_TIMEOUT_MS = Number(process.env.POOL_LOAD_TIMEOUT_MS || 60 * 60 * 1000) // weights to workers over Wi-Fi can take a while
const MISSES_BEFORE_LOST = 3
// While the model loads, gigabytes of weights saturate the Wi-Fi and the worker, so heartbeats are
// slow. Only give up on a worker after ~2 minutes of silence then (a dead worker also fails the load).
const MISSES_WHILE_LOADING = Number(process.env.POOL_LOADING_MISSES || 40)
const MAX_PROMPT_CHARS = 24000
// Joining: look for new workers this often while ready; a newcomer must answer this many checks in
// a row before we re-split (a laptop flapping on the hotspot must not restart the pool every time).
const JOIN_CHECK_MS = Number(process.env.POOL_JOIN_CHECK_MS || 10000)
const JOIN_CONFIRMATIONS = 2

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

/** Memory this laptop can give the model (GPU budget on a Mac, VRAM with CUDA, RAM on CPU). */
function hostUsable() {
  return usableMemory(config.hostDevice)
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
/** `joined: true` marks a worker that triggered the restart, so the next start can say so. */
function saveKnownWorkers(members) {
  const workers = members.filter((m) => m.role === 'worker').map(({ name, url, joined }) => ({ name, url, ...(joined ? { joined: true } : {}) }))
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
    if (alive.length >= config.minWorkers) {
      // A Hyperswarm lookup can miss a peer. If a known worker (e.g. the one that just joined) still
      // answers its heartbeat, look again a couple of times rather than loading without it, which
      // would only make the join watcher restart us again. A worker that is gone answers nothing,
      // so we never wait for it.
      // Try harder for a worker whose join triggered this restart.
      const attempts = missing.some((k) => k.joined) ? 6 : 3
      if (!config.servers.length && attempt < attempts && missing.length) {
        const stillThere = (await Promise.all(missing.map(async (k) => ((await heartbeat(k.url)) ? k : null)))).filter(Boolean)
        if (stillThere.length) {
          setState('discovering', `${stillThere.map((k) => k.name).join(', ')} is online but not on the topic yet — looking again`)
          continue
        }
      }
      return alive
    }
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
      // Prefer the worker's own estimate (GPU budget / VRAM / RAM, from its heartbeat), then what
      // discovery reports for the device, then raw RAM.
      usableGB: info?.usableGB ?? (device.freeMemory ? round(device.freeMemory / GB) : info?.totalMemory ? round(info.totalMemory / GB) : null),
      usableNote: info?.usableNote ?? (device.freeMemory ? `${device.alias} free memory` : 'RAM'),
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
  // How the engine's load log names each device: RPC<index on that worker>[host:port].
  const engineNames = [
    ...(config.hostDevice === 'none' ? [] : [config.hostDevice]),
    ...deviceMap.map((d) => {
      const { host, port } = endpointOf(d.url)
      return `RPC${d.index ?? 0}[${host}:${port}]`
    })
  ]
  // "auto": each laptop gets layers in proportion to the memory it can give (works for any mix of
  // Macs and PCs, and for laptops that join later). An array gives fixed weights in device order.
  const configuredSplit = Array.isArray(config.split) && config.split.length === devices.length
  const usable = describeMembers(workers, null).map((m) => Number(m.usableGB) || 0)
  const auto = config.split === 'auto' && usable.length === devices.length && usable.every((u) => u > 0)
  const weights = configuredSplit ? config.split : auto ? usable.map((u) => round(u)) : devices.map(() => 1)
  console.log(
    `[pool] split over ${devices.join(', ')}: ${
      configuredSplit
        ? `config split ${weights.join(':')}`
        : auto
          ? `auto by usable memory ${weights.map((w) => `${w} GB`).join(' : ')}`
          : `equal weights${Array.isArray(config.split) ? ` (config split ${config.split.join(':')} is for ${config.split.length} devices, not ${devices.length})` : config.split === 'auto' ? ' (some laptops did not report usable memory)' : ''}`
    }`
  )
  status.members = describeMembers(workers, weights)
  status.split = { devices, weights }
  const known = loadKnownWorkers()
  const joined = known
    .filter((k) => k.joined && workers.some((w) => w.url === k.url))
    .map((k) => status.members.find((m) => m.url === k.url)?.name ?? k.name)
  // Say "joined" once only, even if this load fails and we restart again.
  if (known.some((k) => k.joined)) {
    try {
      saveKnownWorkers(known.map(({ name, url }) => ({ role: 'worker', name, url })))
    } catch {}
  }
  const joinedNote = joined.length ? `${joined.join(', ')} joined — ` : ''
  setState('loading', `${joinedNote}Loading ${model.label} across ${status.members.length} laptops`)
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
  applyLoadLog(buffers.stop(), devices, engineNames)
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
  const re = /\b([A-Za-z]+\d*)(?:_Mapped)?(\[[^\]]*\])?\s+(model|KV|compute|output) buffer size =\s+([\d.]+) MiB/
  let unsubscribe = () => {}
  try {
    unsubscribe = subscribeServerLogs((log) => {
      const m = re.exec(String(log.message))
      if (!m) return
      // Keep the "[host:port]" suffix: each worker numbers its own devices, so two one-GPU workers
      // both log as RPC0 and only the endpoint tells them apart.
      const name = m[1] + (m[2] ?? '')
      const entry = perDevice.get(name) ?? { model: 0, kv: 0, compute: 0 }
      const kind = m[3] === 'KV' ? 'kv' : m[3] === 'output' ? 'compute' : m[3]
      entry[kind] += Number(m[4])
      perDevice.set(name, entry)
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
function applyLoadLog(perDevice, devices, engineNames) {
  if (!perDevice.size) return
  const MiB = 1024 * 1024
  // status.members, devices and engineNames are in the same order (host first, then deviceMap).
  const entryOf = (i) => perDevice.get(engineNames[i]) ?? perDevice.get(devices[i])
  for (const [i, member] of status.members.entries()) {
    const entry = entryOf(i)
    if (!entry) continue
    // The host also holds the CPU-side buffers (token embeddings, output staging).
    const cpu = member.role === 'host' ? perDevice.get('CPU') : null
    const mib = entry.model + entry.kv + entry.compute + (cpu ? cpu.model + cpu.kv + cpu.compute : 0)
    member.sliceGB = round((mib * MiB) / GB, 2)
    member.sliceSource = 'log'
  }
  const kv = devices.map((_, i) => entryOf(i)?.kv ?? 0)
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
  const uptimes = new Map()
  let running = false
  setInterval(async () => {
    if (running) return // a slow tick (e.g. over the tunnel) must not overlap the next one
    running = true
    try {
      await Promise.all(
        status.members
          .filter((m) => m.role === 'worker')
          .map(async (member) => {
            const loading = status.state === 'loading'
            const info = await heartbeat(member.url, loading ? 5000 : 2500)
            misses.set(member.url, info ? 0 : (misses.get(member.url) ?? 0) + 1)
            // A worker that restarted between two checks answers again, but our RPC connection to it
            // is gone: its uptime going backwards counts as lost.
            const restarted = info && uptimes.has(member.url) && Number(info.uptimeMs) < uptimes.get(member.url)
            if (info) uptimes.set(member.url, Number(info.uptimeMs))
            member.online = !restarted && misses.get(member.url) < (loading ? MISSES_WHILE_LOADING : MISSES_BEFORE_LOST)
          })
      )
      const lost = status.members.filter((m) => !m.online)
      if ((status.state === 'ready' || status.state === 'loading') && lost.length) {
        setState('down', `Lost ${lost.map((m) => m.name).join(', ')} — restarting the pool host`)
        setTimeout(() => restart(), 1500)
      }
    } catch (error) {
      console.warn('[pool] worker check failed:', error.message)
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
let pendingRequests = 0 // running + queued; the join watcher only restarts when this is 0
let joiningNames = null // set while a confirmed newcomer waits for the queue to drain: no new requests
function runSerial(task) {
  pendingRequests++
  const next = queue
    .catch(() => {})
    .then(task)
    .finally(() => pendingRequests--)
  queue = next
  return next
}

/**
 * Workers that are online but not in the loaded pool. Static mode: configured servers we did not
 * load. Discovery mode: workers announced on the topic (private addresses only, with a usable device).
 * @returns {Promise<{url: string, name: string}[]>}
 */
async function joinCandidates(loadedUrls) {
  let urls
  if (config.servers.length) {
    urls = config.servers.filter((url) => !loadedUrls.has(url))
  } else {
    let found = []
    try {
      found = await discoverRpcServers({ topic: config.topic, timeoutMs: config.discoveryTimeoutMs })
    } catch (error) {
      console.warn('[pool] join check: discovery failed:', error.message)
    }
    urls = found
      .filter((c) => !loadedUrls.has(c.url) && isPrivateIPv4(endpointOf(c.url).host) && usableDevices([c]).length > 0)
      .map((c) => c.url)
  }
  const checked = await Promise.all(
    [...new Set(urls)].map(async (url) => {
      const info = await heartbeat(url)
      if (!info) return null
      workerInfo.set(url, info)
      return { url, name: config.workerNames[url] || info.name || `Worker ${url}` }
    })
  )
  return checked.filter(Boolean)
}

/**
 * "Join the pool": while ready, every JOIN_CHECK_MS look for workers that are online but not loaded.
 * Once one has answered JOIN_CONFIRMATIONS checks in a row, wait for the request queue to drain,
 * then restart (exit 75) so the next start loads the model split across everyone.
 */
function watchForJoins(loadedWorkers) {
  const loadedUrls = new Set(loadedWorkers.map((w) => w.url))
  const hostCount = config.hostDevice === 'none' ? 0 : 1
  const streak = new Map() // url -> {url, name, count}
  let running = false
  setInterval(async () => {
    if (running || status.state !== 'ready') return
    running = true
    try {
      const candidates = await joinCandidates(loadedUrls)
      for (const url of streak.keys()) if (!candidates.some((c) => c.url === url)) streak.delete(url)
      for (const c of candidates) {
        const count = (streak.get(c.url)?.count ?? 0) + 1
        streak.set(c.url, { ...c, count })
        if (count === 1) console.log(`[pool] ${c.name} (${c.url}) is online but not in the pool — confirming`)
      }
      const confirmed = [...streak.values()].filter((c) => c.count >= JOIN_CONFIRMATIONS)
      if (!confirmed.length) return

      // Don't cut off an answer: wait until nothing is running or queued.
      // Turn away new requests meanwhile (503; client apps fall back to local) so a busy pool
      // still drains and the join cannot be postponed forever.
      if (pendingRequests > 0) {
        joiningNames = confirmed.map((c) => c.name).join(', ')
        console.log(`[pool] ${joiningNames} ready to join — finishing ${pendingRequests} request(s) first`)
        while (pendingRequests > 0 && status.state === 'ready') await new Promise((r) => setTimeout(r, 500))
        // The answer may have taken minutes: make sure the newcomers are still there.
        const back = await Promise.all(confirmed.map((c) => heartbeat(c.url)))
        confirmed.forEach((c, i) => back[i] || streak.delete(c.url))
        if (back.some((b) => !b)) {
          joiningNames = null // nobody to add after all; reopen the pool
          return
        }
      }
      if (status.state !== 'ready') return // e.g. a worker was lost meanwhile; that restart wins

      const names = confirmed.map((c) => c.name).join(', ')
      const laptops = hostCount + loadedUrls.size + confirmed.length
      // Setting a non-ready state first makes new requests get a 503 instead of starting a generation.
      setState('loading', `${names} joined — re-splitting the model across ${laptops} laptops`)
      try {
        saveKnownWorkers([...status.members, ...confirmed.map((c) => ({ role: 'worker', name: c.name, url: c.url, joined: true }))])
      } catch (error) {
        console.warn('[pool] could not save known workers:', error.message)
      }
      // Give the dashboard a moment to show the join message, then restart exactly like a lost worker
      // does (SIGKILL the QVAC child, exit 75).
      await new Promise((r) => setTimeout(r, 1500))
      restart()
    } catch (error) {
      // e.g. getRpcDeviceMap rejecting an odd inventory: skip this round rather than crash the host
      console.warn('[pool] join check failed:', error.message)
    } finally {
      running = false
    }
  }, JOIN_CHECK_MS).unref()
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
    if (joiningNames) return res.status(503).json({ error: { message: `${joiningNames} is joining the pool — re-splitting after the current answer` } })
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
        if (model.noThink) {
          // Qwen3's soft switch: "/no_think" in the latest user turn turns its reasoning phase off
          // (a separate system message is ignored by some chat templates).
          const last = history.findLastIndex((m) => m.role === 'user')
          if (last !== -1 && !history[last].content.includes('/no_think')) history[last] = { ...history[last], content: `${history[last].content} /no_think` }
        }
        const run = completion({ modelId, history, stream: true, captureThinking: true })
        const stopIfGone = () => aborted && cancel({ requestId: run.requestId }).catch(() => {})
        res.on('close', stopIfGone)
        // A worker that vanishes mid-answer can leave the RPC pipeline blocked rather than erroring.
        // If nothing arrives for STALL_MS, restart the host; the client app falls back to local.
        // The first event waits for prompt prefill across the laptops, so it gets a longer window.
        let watchdog = setTimeout(stalled, FIRST_EVENT_MS)
        try {
          for await (const event of run.events) {
            clearTimeout(watchdog)
            watchdog = setTimeout(stalled, STALL_MS)
            if (event.type !== 'contentDelta' || aborted) continue
            firstTokenMs ??= Date.now() - started
            tokens++
            if (stream) res.write(chunk({ content: event.text }))
          }
        } finally {
          // Also on errors (e.g. context overflow), or the stall timer would restart a healthy pool.
          clearTimeout(watchdog)
          res.off('close', stopIfGone)
        }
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
    watchForJoins(workers)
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
