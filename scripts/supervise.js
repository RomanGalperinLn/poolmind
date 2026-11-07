// Cross-platform restart loop (replaces the bash `while true` loops so npm scripts work on Windows).
//   node scripts/supervise.js <restartExitCode> <script.js> [args...]
// Runs `node --env-file-if-exists=.env <script.js> [args...]` from the repo root and restarts it 2 s
// after it exits with <restartExitCode>. Any other exit ends the supervisor with that exit code.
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

let child = null
let stopping = false

function start() {
  child = spawn(process.execPath, ['--env-file-if-exists=.env', path.resolve(root, script), ...args], { cwd: root, stdio: 'inherit' })
  child.on('error', (error) => {
    console.error(`[${label}] could not start: ${error.message}`)
    process.exit(1)
  })
  child.on('exit', (code, signal) => {
    child = null
    if (code === restartCode && !stopping) {
      console.log(`[${label}] exited with ${code} — restarting in 2 s…`)
      setTimeout(start, 2000)
      return
    }
    if (code !== restartCode && code !== 0 && !stopping) console.log(`[${label}] exited with ${code ?? signal} — not restarting`)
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
