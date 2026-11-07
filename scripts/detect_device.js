// Prints the ggml device start_worker.js will use with the same arguments, and why.
//   node --env-file-if-exists=.env scripts/detect_device.js [--device CPU]
//   → e.g. "CUDA0 — NVIDIA GeForce RTX 4060 Laptop GPU (CUDA)" or "CPU — no NVIDIA GPU (…)"
import { detectGpuDevice } from '../server/devices.js'

const args = process.argv.slice(2)
const forced = args.includes('--device') ? args[args.indexOf('--device') + 1] : process.env.WORKER_DEVICE
if (forced) console.log(`${forced} — set by ${args.includes('--device') ? '--device' : 'WORKER_DEVICE'}`)
else {
  const { device, reason } = detectGpuDevice()
  console.log(`${device} — ${reason}`)
}
