// Pool worker (laptops B, C): runs QVAC's in-process GGML RPC server on the LAN and
// announces it on the pool's Hyperswarm topic so the pool host finds it by topic, not IP.
//   node scripts/start_worker.js [--host 192.168.x.y] [--port 50052] [--name "Laptop B"] [--device MTL0|CUDA0|Vulkan0|CPU] [--verbose]
// Heartbeat for the pool host is served on port + 1.
// Default device: MTL0 on macOS, CUDA0 on Windows/Linux with a usable NVIDIA GPU, else CPU (server/devices.js).
// Local single-machine test (nothing exposed, no announcement):
//   node scripts/start_worker.js --host 127.0.0.1 --port 50052 --no-announce
import { execFileSync } from 'node:child_process'
import http from 'node:http'
import os from 'node:os'
import { startRpcServer, stopRpcServer, close, heartbeat } from '@qvac/sdk'
import { setGlobalConsoleOutput, setGlobalLogLevel } from '@qvac/sdk/logging'
import { loadPoolConfig, lanAddress, usingPlaceholderTopic } from '../server/poolConfig.js'
import { detectGpuDevice, usableMemory } from '../server/devices.js'

const args = process.argv.slice(2)
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)

const config = loadPoolConfig()
let qvacPids = null // the SDK's QVAC child process, recorded once the RPC server is up
if (args.includes('--verbose')) {
  // Shows the native RPC server's own log (connections, errors) in this terminal.
  setGlobalConsoleOutput(true)
  setGlobalLogLevel('debug')
}
const host = arg('--host') || process.env.WORKER_HOST || hotspotAddress()
const port = Number(arg('--port') || process.env.WORKER_PORT || 50052)
const name = arg('--name') || process.env.WORKER_NAME || os.hostname().replace(/\.local$/, '')
const announce = !args.includes('--no-announce')
// Expose exactly one device. Without this the server also offers its CPU "BLAS" device, and layers
// placed there abort the worker (BLAS cannot run ops such as RMS_NORM).
const chosenDevice = arg('--device') || process.env.WORKER_DEVICE
const detected = chosenDevice ? null : detectGpuDevice()
let device = chosenDevice || detected.device
const loopback = host === '127.0.0.1' || host === 'localhost'

if (announce && usingPlaceholderTopic(config)) {
  console.error('✖ Refusing to announce on the example topic: anyone could find this worker. Set POOL_SECRET in .env or a unique "topic" in config/pool.json.')
  process.exit(1)
}

if (announce && loopback) {
  console.error('✖ Announcing needs a private LAN address (QVAC refuses to advertise 127.0.0.1). Use --no-announce for local tests.')
  process.exit(1)
}

if (!host) {
  console.error('✖ No private LAN address found. Join the team hotspot or pass --host <ip>.')
  process.exit(1)
}

console.log(`  device ${device}${detected ? ` — ${detected.reason}` : ' (set by --device / WORKER_DEVICE)'}`)

// Keep the weights the pool host sends in a local cache, so only the first load pays the network
// transfer and every reload after it (restart, re-split, resilience demo) is nearly instant.
// Opt-in with --cache (not yet tested end to end; any client that can connect can write to the cache).
const cache = args.includes('--cache') || process.env.WORKER_CACHE === '1'
if (cache) console.log('  weight cache on: reloads after the first should skip the network transfer')

const startServer = () =>
  startRpcServer({
    host,
    port,
    device,
    cache,
    // The pool needs LAN access; only run this on the team's own hotspot.
    ...(loopback ? {} : { allowNonLoopbackHost: true }),
    ...(announce ? { discoveryTopic: config.topic } : {})
  })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const BIND_RETRIES = 5
const BIND_RETRY_MS = 2000
// QVAC liveness watch: one heartbeat() every 5 s, 3 s timeout, exit after 3 misses in a row.
const WATCH_INTERVAL_MS = 5000
// Generous: while the pool host streams gigabytes of weights into this worker, its QVAC process
// answers slowly. A crashed process is caught at once by the PID check instead.
const HEARTBEAT_TIMEOUT_MS = Number(process.env.WORKER_HEARTBEAT_TIMEOUT_MS || 10000)
const MAX_MISSED_HEARTBEATS = Number(process.env.WORKER_MAX_MISSED_HEARTBEATS || 12)

/** The port may still be held for a moment by a QVAC process we just killed (supervisor restart). */
function isAddressInUse(error) {
  const text = `${error?.code} ${error?.message} ${error?.details} ${error?.cause?.message}`
  return /EADDRINUSE|address already in use|in use|bind/i.test(text)
}

async function startServerWithRetry() {
  for (let attempt = 1; ; attempt++) {
    try {
      return await startServer()
    } catch (error) {
      if (attempt > BIND_RETRIES || !isAddressInUse(error)) throw error
      console.error(`⚠ RPC port ${port} not available yet (${error?.details || error?.message}) — retry ${attempt}/${BIND_RETRIES} in ${BIND_RETRY_MS / 1000} s…`)
      await sleep(BIND_RETRY_MS)
    }
  }
}

let server
let stopping = false
try {
  try {
    server = await startServerWithRetry()
  } catch (error) {
    // An auto-picked CUDA0 can still be missing at runtime (driver / cuBLAS mismatch): fall back to CPU.
    if (!detected || device === 'CPU' || !/device/i.test(`${error?.name} ${error?.code} ${error?.message}`)) throw error
    console.error(`⚠ ${device} unavailable (${error.message}) — falling back to CPU`)
    device = 'CPU'
    server = await startServer()
  }
  console.log(`✓ PoolMind worker serving ${server.url} on ${device}`)
  if (announce) console.log(`  announced on topic "${config.topic}" — the pool host will find it automatically`)
  else console.log('  not announced — list it in POOL_SERVERS / config "servers" on the pool host')
  startHeartbeat()
  watchQvacWorker()
  console.log('  ⚠ rpc-server is unauthenticated: private hotspot only. Ctrl+C to stop.')
} catch (error) {
  console.error('✖ Could not start RPC server:', error)
  await withTimeout(close(), 3000)
  killQvacChildren()
  process.exit(1)
}

/**
 * Liveness for the pool host on RPC port + 1. The RPC server itself serves one client at a time,
 * so probing its port while the host is connected would queue up and look like a dead worker.
 */
function startHeartbeat() {
  const startedAt = Date.now()
  // Once, now that the device is final: on CUDA this runs nvidia-smi synchronously, which on every
  // request could stall the event loop long enough for the pool host to miss heartbeats.
  const memory = usableMemory(device)
  http
    .createServer((req, res) => {
      if (req.url !== '/health') return res.writeHead(404).end()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, name, device, ...memory, rpcUrl: server.url, totalMemory: os.totalmem(), uptimeMs: Date.now() - startedAt }))
    })
    .on('error', (error) => {
      console.error(`✖ Heartbeat port ${port + 1} unavailable (${error.code}). Pick another --port.`)
      killQvacChildren()
      process.exit(1)
    })
    .listen(port + 1, host, () => console.log(`  heartbeat on http://${host}:${port + 1}/health as "${name}"`))
}

/**
 * If the QVAC worker process dies (e.g. a native abort while serving), the RPC server is gone but
 * this Node process would keep answering /health. Exit instead so the pool host sees us leave;
 * scripts/supervise.js (npm run worker) restarts a clean worker.
 */
/** PIDs of this process's children (the SDK's QVAC worker). POSIX only; [] elsewhere or on error. */
function childPids() {
  if (process.platform === 'win32') return []
  try {
    return execFileSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).split('\n').filter(Boolean)
  } catch {
    return []
  }
}

/**
 * SIGKILL the SDK's QVAC child(ren). The SDK only SIGTERMs them on exit, and a wedged child would
 * keep the RPC port bound, so the supervisor's restart would fail to bind.
 */
function killQvacChildren() {
  for (const pid of childPids()) {
    try {
      process.kill(Number(pid), 'SIGKILL')
    } catch {
      // already gone
    }
  }
}

/** Resolves with the promise's value, or with `fallback` after `ms` (never rejects). */
function withTimeout(promise, ms, fallback) {
  let timer
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => (timer = setTimeout(() => resolve(fallback), ms)))
  ]).finally(() => clearTimeout(timer))
}

/** Exit code 70 tells scripts/supervise.js to restart this worker. */
function exitForRestart(reason) {
  console.error(`✖ QVAC RPC ${reason} — exiting so the pool host notices`)
  killQvacChildren()
  process.exit(70)
}

function watchQvacWorker() {
  qvacPids = childPids().join(',')
  let missed = 0
  // A self-rescheduling timeout rather than setInterval, so a slow check never overlaps the next.
  const check = async () => {
    const ok = await withTimeout(heartbeat().then(() => true), HEARTBEAT_TIMEOUT_MS, false)
    if (stopping) return
    // After a crash the SDK quietly spawns a fresh QVAC process on the next call, which answers
    // heartbeat() but has no RPC server. On macOS/Linux a changed child PID reveals that.
    // (Never probe the RPC port itself: it serves one client at a time, so probes pile up in its
    // backlog while the pool is connected and block the next coordinator's connection.)
    const pids = childPids().join(',')
    if (qvacPids && pids && pids !== qvacPids) return exitForRestart(`server is gone (QVAC process restarted: ${qvacPids} → ${pids})`)
    missed = ok ? 0 : missed + 1
    if (missed >= MAX_MISSED_HEARTBEATS) return exitForRestart(`worker stopped responding (${missed} heartbeats missed)`)
    if (missed) console.error(`⚠ QVAC heartbeat missed (${missed}/${MAX_MISSED_HEARTBEATS})`)
    setTimeout(check, WATCH_INTERVAL_MS).unref()
  }
  setTimeout(check, WATCH_INTERVAL_MS).unref()
}


/**
 * Private IPv4 of the real network adapter. Windows laptops often also have Hyper-V / WSL / VPN
 * adapters with private addresses that the other laptops cannot reach, so skip those by name.
 */
function hotspotAddress() {
  const virtual = /vEthernet|Hyper-V|WSL|VirtualBox|VMware|Loopback|Bluetooth|docker|vboxnet|vmnet|utun|tailscale|zerotier|wireguard/i
  for (const [ifname, addrs] of Object.entries(os.networkInterfaces())) {
    if (virtual.test(ifname)) continue
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) return a.address
    }
  }
  return lanAddress()
}

async function shutdown() {
  if (stopping) return
  stopping = true
  console.log('\nStopping worker…')
  const graceful = async () => {
    try {
      await stopRpcServer({ serverId: server.serverId })
    } catch (error) {
      console.error(`⚠ stopRpcServer failed: ${error?.message}`)
    }
    await close()
    return true
  }
  if (!(await withTimeout(graceful(), 3000, false))) console.error('⚠ QVAC did not stop within 3 s — killing it')
  killQvacChildren()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
