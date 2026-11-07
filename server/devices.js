// Which ggml device a PoolMind worker (or host) should offer on this machine.
//
// What the QVAC fabric 0.25.0 native packages ship (checked from the npm tarballs, not installed):
//   @qvac/fabric-darwin-arm64  one .bare addon with Metal built in → device "MTL0".
//   @qvac/fabric-win32-x64     qvac-ggml-cuda.dll, qvac-ggml-vulkan.dll, qvac-ggml-rpc.dll and
//                              CPU variants qvac-ggml-cpu-{x64,sse42,sandybridge,haswell,skylakex,
//                              cannonlake,cascadelake,icelake,alderlake}.dll (ggml picks the best).
//   @qvac/fabric-linux-x64     the same set as .so files, plus libqvac-ggml-hip.so (AMD ROCm).
// The CUDA backend is NOT self-contained. qvac-ggml-cuda.dll links the CUDA runtime statically but
// imports cublas64_13.dll (the Linux .so needs libcublas.so.13 / libcudart.so.13), i.e. cuBLAS from
// CUDA Toolkit 13.x, and needs an NVIDIA driver that supports CUDA 13 (R580 or newer). Per
// @qvac/llm-llamacpp's README, on Windows those DLLs are loaded from %CUDA_PATH%\bin\x64, not PATH.
// Without them ggml silently skips the CUDA backend and the RPC server rejects "CUDA0" as unknown.
//
// Policy (team decision): CUDA when an NVIDIA GPU and its runtime are present, otherwise CPU.
// Never Vulkan by default: without CUDA it would land on the Intel Iris Xe iGPU, which we avoid.
// Anyone can still force a device with --device / WORKER_DEVICE (or POOL_HOST_DEVICE on the host).
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CUDA_MAJOR = 13 // from the fabric's cuBLAS import: cublas64_13.dll / libcublas.so.13
const require = createRequire(import.meta.url)

/** The device name to use by default on this OS: 'MTL0', 'CUDA0' or 'CPU'. */
export function defaultGpuDevice() {
  return detectGpuDevice().device
}

/** Same as defaultGpuDevice(), plus a one-line human explanation of the choice. */
export function detectGpuDevice() {
  if (process.platform === 'darwin') return { device: 'MTL0', reason: 'Apple GPU (Metal)' }
  if (process.platform !== 'win32' && process.platform !== 'linux') return { device: 'CPU', reason: `no GPU backend for ${process.platform}` }

  if (process.env.CUDA_VISIBLE_DEVICES === '-1') return { device: 'CPU', reason: 'CUDA disabled by CUDA_VISIBLE_DEVICES=-1' }
  const gpu = nvidiaGpu()
  if (!gpu) return { device: 'CPU', reason: 'no NVIDIA GPU (nvidia-smi not found or failed)' }
  if (!fabricHasCuda()) return { device: 'CPU', reason: `${gpu} found, but the installed QVAC fabric has no CUDA backend` }
  const driverCuda = driverCudaVersion()
  if (driverCuda && driverCuda < CUDA_MAJOR) {
    return { device: 'CPU', reason: `${gpu} found, but its driver supports CUDA ${driverCuda}; QVAC needs CUDA ${CUDA_MAJOR} (update the NVIDIA driver to R580+)` }
  }
  const cublas = findCublas()
  if (!cublas.found) return { device: 'CPU', reason: `${gpu} found, but ${cublas.missing}` }
  return { device: 'CUDA0', reason: `${gpu} (CUDA)` }
}

function run(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null
  }
}

/** Name of the first NVIDIA GPU, or null. `nvidia-smi -L` prints "GPU 0: <name> (UUID: …)". */
function nvidiaGpu() {
  const out = run('nvidia-smi', ['-L'])
  const line = out?.split(/\r?\n/).find((l) => l.startsWith('GPU '))
  if (!line) return null
  return line.replace(/^GPU \d+:\s*/, '').replace(/\s*\(UUID.*$/, '') || 'NVIDIA GPU'
}

/** Highest CUDA major version the installed driver supports ("CUDA Version: 13.0" in nvidia-smi's banner). */
function driverCudaVersion() {
  const match = run('nvidia-smi', [])?.match(/CUDA Version:\s*(\d+)/)
  return match ? Number(match[1]) : null
}

function fabricHasCuda() {
  const pkg = `fabric-${process.platform}-${process.arch}`
  const lib = process.platform === 'win32' ? 'qvac-ggml-cuda.dll' : 'libqvac-ggml-cuda.so'
  const libDir = path.join('prebuilds', `${process.platform}-${process.arch}`, `qvac__${pkg}`)
  return fabricPackageDirs(pkg).some((dir) => fs.existsSync(path.join(dir, libDir, lib)))
}

/** Where npm may have put @qvac/fabric-<platform>-<arch>: next to @qvac/fabric, or nested inside it. */
function fabricPackageDirs(pkg) {
  const dirs = []
  try {
    const fabric = path.dirname(require.resolve('@qvac/fabric/package'))
    dirs.push(path.join(fabric, '..', pkg), path.join(fabric, 'node_modules', '@qvac', pkg))
  } catch {
    // @qvac/fabric not resolvable from here; fall back to the project's node_modules
  }
  dirs.push(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', '@qvac', pkg))
  return dirs
}

/**
 * Is CUDA 13's cuBLAS loadable? Windows: cublas64_13.dll in %CUDA_PATH%\bin\x64 (where QVAC loads it
 * from; \bin and PATH accepted too). Linux: libcublas.so.13 known to the loader.
 */
function findCublas() {
  if (process.platform === 'win32') {
    const dll = `cublas64_${CUDA_MAJOR}.dll`
    const has = (dir) => fs.existsSync(path.join(dir, dll))
    const cudaPath = process.env.CUDA_PATH
    if (cudaPath && (has(path.join(cudaPath, 'bin', 'x64')) || has(path.join(cudaPath, 'bin')))) return { found: true }
    const other = Object.entries(process.env)
      .filter(([key]) => /^CUDA_PATH_V/i.test(key))
      .map(([, dir]) => dir)
      .find((dir) => has(path.join(dir, 'bin', 'x64')) || has(path.join(dir, 'bin')))
    if (other) return { found: false, missing: `${dll} is in ${other} but CUDA_PATH is ${cudaPath ?? 'unset'} (set CUDA_PATH=${other} and open a new terminal)` }
    if ((process.env.PATH || '').split(';').filter(Boolean).some(has)) return { found: true }
    return { found: false, missing: `${dll} was not found: install the NVIDIA CUDA Toolkit ${CUDA_MAJOR}.x (it sets CUDA_PATH), then open a new terminal` }
  }
  const lib = `libcublas.so.${CUDA_MAJOR}`
  const ldDirs = (process.env.LD_LIBRARY_PATH || '').split(':').filter(Boolean)
  if (ldDirs.some((dir) => fs.existsSync(path.join(dir, lib)))) return { found: true }
  if (run('ldconfig', ['-p'])?.includes(lib) || run('/sbin/ldconfig', ['-p'])?.includes(lib)) return { found: true }
  return { found: false, missing: `${lib} was not found: install the CUDA ${CUDA_MAJOR} runtime / cuBLAS or add it to LD_LIBRARY_PATH` }
}

/**
 * Memory this laptop can give its slice of the model, for the dashboard and the "auto" split.
 * - Apple Silicon (MTL*): the GPU may only wire part of unified memory by default, about 2/3 up to
 *   32 GB and 3/4 above (raise with `sudo sysctl iogpu.wired_limit_mb=<MB>`).
 * - CUDA: the GPU's VRAM from nvidia-smi.
 * - CPU: RAM minus ~4 GB for the OS and the app.
 * @returns {{usableGB: number, usableNote: string}}
 */
export function usableMemory(device) {
  const ramGB = os.totalmem() / 1024 ** 3
  const round = (n) => Math.round(n * 10) / 10
  if (/^MTL/.test(device)) return { usableGB: round(ramGB * (ramGB <= 32 ? 2 / 3 : 3 / 4)), usableNote: 'macOS default GPU budget' }
  if (/^CUDA/.test(device)) {
    try {
      const mib = execFileSync('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 4000 })
      const index = Number(device.replace(/\D/g, '') || 0)
      const value = Number(mib.trim().split('\n')[index])
      if (value > 0) return { usableGB: round(value / 1024), usableNote: 'GPU VRAM' }
    } catch {
      // fall through to RAM
    }
  }
  return { usableGB: round(Math.max(ramGB - 4, ramGB / 2)), usableNote: 'RAM minus ~4 GB for the OS' }
}
