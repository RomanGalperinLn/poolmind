import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultGpuDevice } from './devices.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function loadPoolConfig() {
  const custom = path.join(root, 'config', 'pool.json')
  const example = path.join(root, 'config', 'pool.example.json')
  const file = fs.existsSync(custom) ? custom : example
  const config = JSON.parse(fs.readFileSync(file, 'utf8'))
  return {
    topic: process.env.POOL_TOPIC || topicFrom(config.topic),
    poolUrl: process.env.POOL_URL || config.poolUrl || 'http://127.0.0.1:8080',
    hostPort: Number(process.env.POOL_PORT || config.hostPort || 8080),
    hostName: config.hostName || os.hostname().replace(/\.local$/, ''),
    hostDevice: process.env.POOL_HOST_DEVICE ?? config.hostDevice ?? defaultHostDevice(),
    minWorkers: Number(process.env.POOL_MIN_WORKERS ?? config.minWorkers ?? 2),
    discoveryTimeoutMs: Number(config.discoveryTimeoutMs ?? 5000),
    // POOL_SPLIT=auto or e.g. POOL_SPLIT=6,1 (weights in device order: host first, then workers by address).
    split: process.env.POOL_SPLIT ? (process.env.POOL_SPLIT === 'auto' ? 'auto' : process.env.POOL_SPLIT.split(',').map(Number)) : (config.split ?? 'equal'),
    workerNames: config.workerNames ?? {},
    servers: (process.env.POOL_SERVERS ? process.env.POOL_SERVERS.split(',') : (config.servers ?? [])).map((u) => u.trim()).filter(Boolean),
    ctxSize: Number(config.ctxSize ?? 4096),
    file
  }
}

function defaultHostDevice() {
  // The pool host contributes its own GPU as the first slice ("none" = workers only).
  // MTL0 on a Mac, CUDA0 with NVIDIA + CUDA 13, else CPU — never Vulkan by default (see devices.js).
  return defaultGpuDevice()
}

/** First private IPv4 address, used by workers to bind the RPC server to the hotspot LAN. */
export function lanAddress() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) return a.address
    }
  }
  return null
}

const PLACEHOLDER = 'change-me'

/** The example topic is public; with a team secret, derive a private one instead. */
function topicFrom(configured) {
  const secret = process.env.POOL_SECRET
  if (configured?.includes(PLACEHOLDER) && secret) return `poolmind-${crypto.createHash('sha256').update(`topic:${secret}`).digest('hex').slice(0, 24)}`
  return configured
}

export function usingPlaceholderTopic(config) {
  return !config.topic || config.topic.includes(PLACEHOLDER)
}

/** Bearer token for the pool host's HTTP API, derived from POOL_SECRET (null when unset). */
export function apiToken() {
  const secret = process.env.POOL_SECRET
  return secret ? crypto.createHash('sha256').update(`api:${secret}`).digest('hex') : null
}

export function isPrivateIPv4(host) {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(host)
}
