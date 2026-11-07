// Pears transport for the pool: carry each worker's RPC + heartbeat ports over Hyperswarm
// (hypertele), end-to-end encrypted and authenticated, instead of raw LAN TCP.
//
// Every key is derived from a shared team secret and the worker's name, so nobody types IPs
// or public keys: only laptops that know POOL_SECRET can reach a worker's RPC server, and the
// RPC server itself only listens on 127.0.0.1.
//
// Worker laptop (run the worker on loopback first):
//   npm run worker -- --host 127.0.0.1 --no-announce --name laptop-b
//   npm run tunnel -- worker laptop-b [--port 50052]          (POOL_SECRET from .env)
// Pool host laptop:
//   npm run tunnel -- host laptop-b laptop-c
//   → prints the `npm run pool` command (POOL_SERVERS=127.0.0.1:51000,127.0.0.1:51010)
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * hypertele's CLIs, run as `node <entry.js>`. Spawning node_modules/.bin/* fails on Windows, where
 * those are .cmd shims that spawn() cannot execute without a shell.
 */
function hypertele(command) {
  const pkgFile = createRequire(import.meta.url).resolve('hypertele/package.json')
  const entry = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).bin[command]
  return [process.execPath, [path.join(path.dirname(pkgFile), entry)]]
}

function loadDotEnv() {
  const file = path.join(root, '.env')
  if (!fs.existsSync(file)) return
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}
loadDotEnv()

const [role, ...rest] = process.argv.slice(2)
const flag = (name, fallback) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : fallback)
const names = rest.filter((a, i) => !a.startsWith('--') && !rest[i - 1]?.startsWith('--'))
const secret = process.env.POOL_SECRET
if (!secret || secret.length < 32) {
  console.error('✖ Set POOL_SECRET (at least 32 random characters, e.g. `openssl rand -hex 24`, same on every pool laptop) in .env or the environment.')
  process.exit(1)
}
if (!['worker', 'host'].includes(role) || !names.length) {
  console.error('Usage: node scripts/tunnel.js worker <name> [--port 50052]\n       node scripts/tunnel.js host <worker-name>... [--base 51000]')
  process.exit(1)
}

const seedFor = (name, channel) => crypto.createHash('sha256').update(`poolmind:${secret}:${name}:${channel}`).digest('hex')

const children = []
function run(command, args, label) {
  const [cmd, prefixArgs] = hypertele(command)
  const child = spawn(cmd, [...prefixArgs, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const prefix = (chunk) => chunk.toString().trimEnd().split(/\r?\n/).forEach((l) => console.log(`[${label}] ${l.replace(/seed [0-9a-f]{64}/, 'seed <derived>')}`))
  child.stdout.on('data', prefix)
  child.stderr.on('data', prefix)
  child.on('exit', (code) => {
    console.error(`[${label}] exited (${code}) — stopping tunnel`)
    shutdown(1)
  })
  children.push(child)
}
function shutdown(code = 0) {
  for (const c of children) c.kill()
  process.exit(code)
}
process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

if (role === 'worker') {
  const name = names[0]
  const port = Number(flag('--port', 50052))
  run('hypertele-server', ['-l', String(port), '--private', '--seed', seedFor(name, 'rpc')], `${name} rpc :${port}`)
  run('hypertele-server', ['-l', String(port + 1), '--private', '--seed', seedFor(name, 'hb')], `${name} heartbeat :${port + 1}`)
  console.log(`Worker "${name}" reachable over Hyperswarm by laptops that share POOL_SECRET. Keep this running.`)
} else {
  const base = Number(flag('--base', 51000))
  const servers = []
  names.forEach((name, i) => {
    const port = base + i * 10
    run('hypertele', ['-p', String(port), '--private', '-s', seedFor(name, 'rpc')], `${name} rpc → :${port}`)
    run('hypertele', ['-p', String(port + 1), '--private', '-s', seedFor(name, 'hb')], `${name} heartbeat → :${port + 1}`)
    servers.push(`127.0.0.1:${port}`)
  })
  const start =
    process.platform === 'win32'
      ? `$env:POOL_TRANSPORT='Hyperswarm tunnel (encrypted)'; $env:POOL_SERVERS='${servers.join(',')}'; npm run pool`
      : `POOL_TRANSPORT='Hyperswarm tunnel (encrypted)' POOL_SERVERS=${servers.join(',')} npm run pool`
  console.log(`\nStart the pool through the tunnel with:\n  ${start}\n`)
}
