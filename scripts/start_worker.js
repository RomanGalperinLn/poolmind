// Pool worker (laptops B, C): runs QVAC's in-process GGML RPC server on the LAN and
// announces it on the pool's Hyperswarm topic so the pool host finds it by topic, not IP.
//   node scripts/start_worker.js [--host 192.168.x.y] [--port 50052] [--name "Laptop B"] [--device MTL0|Vulkan0|CPU] [--verbose]
// Heartbeat for the pool host is served on port + 1.
// Local single-machine test (nothing exposed, no announcement):
//   node scripts/start_worker.js --host 127.0.0.1 --port 50052 --no-announce
import http from 'node:http'
import os from 'node:os'
import { startRpcServer, stopRpcServer, close, heartbeat } from '@qvac/sdk'
import { setGlobalConsoleOutput, setGlobalLogLevel } from '@qvac/sdk/logging'
import { loadPoolConfig, lanAddress, usingPlaceholderTopic } from '../server/poolConfig.js'

const args = process.argv.slice(2)
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)

const config = loadPoolConfig()
if (args.includes('--verbose')) {
  // Shows the native RPC server's own log (connections, errors) in this terminal.
  setGlobalConsoleOutput(true)
  setGlobalLogLevel('debug')
}
const host = arg('--host') || process.env.WORKER_HOST || lanAddress()
const port = Number(arg('--port') || process.env.WORKER_PORT || 50052)
const name = arg('--name') || process.env.WORKER_NAME || os.hostname().replace(/\.local$/, '')
const announce = !args.includes('--no-announce')
// Expose only the GPU. Without this the server also offers its CPU "BLAS" device, and layers
// placed there abort the worker (BLAS cannot run ops such as RMS_NORM).
const device = arg('--device') || process.env.WORKER_DEVICE || (process.platform === 'darwin' ? 'MTL0' : 'Vulkan0')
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

let server
try {
  server = await startRpcServer({
    host,
    port,
    device,
    // The pool needs LAN access; only run this on the team's own hotspot.
    ...(loopback ? {} : { allowNonLoopbackHost: true }),
    ...(announce ? { discoveryTopic: config.topic } : {})
  })
  console.log(`✓ PoolMind worker serving ${server.url}`)
  if (announce) console.log(`  announced on topic "${config.topic}" — the pool host will find it automatically`)
  else console.log('  not announced — list it in POOL_SERVERS / config "servers" on the pool host')
  startHeartbeat()
  watchQvacWorker()
  console.log('  ⚠ rpc-server is unauthenticated: private hotspot only. Ctrl+C to stop.')
} catch (error) {
  console.error('✖ Could not start RPC server:', error)
  await close()
  process.exit(1)
}

/**
 * Liveness for the pool host on RPC port + 1. The RPC server itself serves one client at a time,
 * so probing its port while the host is connected would queue up and look like a dead worker.
 */
function startHeartbeat() {
  const startedAt = Date.now()
  http
    .createServer((req, res) => {
      if (req.url !== '/health') return res.writeHead(404).end()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, name, rpcUrl: server.url, totalMemory: os.totalmem(), uptimeMs: Date.now() - startedAt }))
    })
    .on('error', (error) => {
      console.error(`✖ Heartbeat port ${port + 1} unavailable (${error.code}). Pick another --port.`)
      process.exit(1)
    })
    .listen(port + 1, host, () => console.log(`  heartbeat on http://${host}:${port + 1}/health as "${name}"`))
}

/**
 * If the QVAC worker process dies (e.g. a native abort while serving), the RPC server is gone but
 * this Node process would keep answering /health. Exit instead so the pool host sees us leave;
 * start_worker.sh restarts a clean worker.
 */
function watchQvacWorker() {
  setInterval(async () => {
    const ok = await Promise.race([heartbeat().then(() => true, () => false), new Promise((r) => setTimeout(() => r(false), 3000))])
    if (!ok && !stopping) {
      console.error('✖ QVAC RPC worker stopped responding — exiting so the pool host notices')
      process.exit(70)
    }
  }, 2000).unref()
}

let stopping = false
async function shutdown() {
  if (stopping) return
  stopping = true
  console.log('\nStopping worker…')
  try {
    await stopRpcServer({ serverId: server.serverId })
  } finally {
    await close()
    process.exit(0)
  }
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
