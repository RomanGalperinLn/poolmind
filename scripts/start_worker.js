// Pool worker (laptops B, C): runs QVAC's in-process GGML RPC server on the LAN and
// announces it on the pool's Hyperswarm topic so the pool host finds it by topic, not IP.
//   node scripts/start_worker.js [--host 192.168.x.y] [--port 50052] [--name "Laptop B"]
import { startRpcServer, stopRpcServer, close } from '@qvac/sdk'
import { loadPoolConfig, lanAddress } from '../server/poolConfig.js'

const args = process.argv.slice(2)
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)

const config = loadPoolConfig()
const host = arg('--host') || process.env.WORKER_HOST || lanAddress()
const port = arg('--port') ? Number(arg('--port')) : undefined

if (!host) {
  console.error('✖ No private LAN address found. Join the team hotspot or pass --host <ip>.')
  process.exit(1)
}

let server
try {
  server = await startRpcServer({
    host,
    ...(port ? { port } : {}),
    allowNonLoopbackHost: true, // the pool needs LAN access; only run this on the team's own hotspot
    discoveryTopic: config.topic
  })
  console.log(`✓ PoolMind worker serving ${server.url}`)
  console.log(`  announced on topic "${config.topic}" — the pool host will find it automatically`)
  console.log('  ⚠ rpc-server is unauthenticated: private hotspot only. Ctrl+C to stop.')
} catch (error) {
  console.error('✖ Could not start RPC server:', error)
  await close()
  process.exit(1)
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
