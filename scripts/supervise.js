// Cross-platform restart loop (replaces the bash `while true` loops so npm scripts work on Windows).
//   node scripts/supervise.js <restartExitCode> <script.js> [args...]
// Runs `node --env-file-if-exists=.env <script.js> [args...]` from the repo root and restarts it when
// it exits with <restartExitCode> or is killed by a signal the supervisor did not send (e.g. macOS
// killing it under memory pressure). Any other exit code means misconfiguration and ends the
// supervisor with that code. Restart delay: 2 s, doubled after each run shorter than 20 s (max 30 s),
// back to 2 s after a run of 60 s or more.
//   npm run pool    → supervise 75 server/coordinator.js    (75 = a worker dropped, re-split)
//   npm run worker  → supervise 70 scripts/start_worker.js (70 = the QVAC RPC server died)
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const [codeArg, script, ...args] = process.argv.slice(2)
const restartCode = Number(codeArg)
if (!Number.isInteger(restartCode) || !script) {
  console.error('Usage: node scripts/supervise.js <restartExitCode> <script.js> [args...]')
  process.exit(2)
}
const label = path.basename(script, '.js')
const isWindows = process.platform === 'win32'
const SIGNAL_NUMBERS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15, SIGBREAK: 21 }

const MIN_DELAY_MS = 2000
const MAX_DELAY_MS = 30000
const QUICK_EXIT_MS = 20000 // a run shorter than this doubles the delay
const STABLE_RUN_MS = 60000 // a run at least this long resets it

let child = null
let stopping = false
let startedAt = 0
let delayMs = MIN_DELAY_MS

function start() {
  if (stopping) process.exit(0)
  startedAt = Date.now()
  child = spawn(process.execPath, ['--env-file-if-exists=.env', path.resolve(root, script), ...args], { cwd: root, stdio: 'inherit' })
  child.on('error', (error) => {
    console.error(`[${label}] could not start: ${error.message}`)
    process.exit(1)
  })
  child.on('exit', (code, signal) => {
    child = null
    // `stopping` is set before we forward a signal, so a signal death here was not ours.
    if (!stopping && (code === restartCode || (code === null && signal))) {
      const ranMs = Date.now() - startedAt
      if (ranMs >= STABLE_RUN_MS) delayMs = MIN_DELAY_MS
      else if (ranMs < QUICK_EXIT_MS) delayMs = Math.min(delayMs * 2, MAX_DELAY_MS)
      const why = code === null ? `was killed by ${signal}` : `exited with ${code}`
      const backoff = delayMs > MIN_DELAY_MS ? ', backing off' : ''
      console.log(`[${label}] ${why} after ${Math.round(ranMs / 1000)} s — restarting in ${delayMs / 1000} s${backoff}…`)
      setTimeout(start, delayMs)
      return
    }
    if (code !== 0 && !stopping) console.log(`[${label}] exited with ${code ?? signal} — not restarting`)
    process.exit(code ?? 128 + (SIGNAL_NUMBERS[signal] ?? 0))
  })
}

function onSignal(signal) {
  stopping = true
  if (!child) process.exit(0) // between restarts
  if (isWindows) {
    // Ctrl+C / Ctrl+Break already reach every process on the console, the child included, and
    // child.kill() on Windows is a hard TerminateProcess. Let the child shut down cleanly; force
    // it only if it hangs.
    setTimeout(() => child?.kill(), 15000).unref()
  } else {
    child.kill(signal)
  }
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', ...(isWindows ? ['SIGBREAK'] : [])]) process.on(signal, () => onSignal(signal))

start()
