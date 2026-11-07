// Downloads (via QVAC's P2P model registry) and caches the models PoolMind needs,
// so Quick mode runs with Wi-Fi off afterwards.
//   npm run setup                                    # the QVAC local model (every laptop)
//   npm run setup -- --pool                          # also the pool model (pool host only, i.e. the MacBook)
//   POOL_MODEL=qwen2.5-14b npm run setup -- --pool   # the backup pool model
//   Windows: .\scripts\setup_models.ps1
import { loadModel, unloadModel, downloadAsset, close } from '@qvac/sdk'
import { LOCAL_LLM, poolModel } from '../server/models.js'
import { defaultGpuDevice } from '../server/devices.js'

const withPool = process.argv.slice(2).includes('--pool')

// Same device choice as server/qvac.js: CPU rather than Vulkan on the Intel iGPU when there is no CUDA.
function localDevice() {
  return process.platform !== 'darwin' && defaultGpuDevice() === 'CPU' ? { device: 'cpu' } : {}
}

/** Download the local model if needed, then load and unload it once to prove it works on this laptop. */
async function fetchLocalModel() {
  let last = -1
  const started = Date.now()
  const modelId = await loadModel({
    modelSrc: LOCAL_LLM.src,
    modelConfig: localDevice(),
    onProgress: (p) => {
      const pct = Math.floor(p.percentage)
      if (pct !== last && pct % 5 === 0) {
        last = pct
        console.log(`  ${LOCAL_LLM.label}: ${pct}% (${(p.downloaded / 1e6).toFixed(0)}/${(p.total / 1e6).toFixed(0)} MB)`)
      }
    }
  })
  await unloadModel({ modelId })
  console.log(`✓ ${LOCAL_LLM.label} ready (${((Date.now() - started) / 1000).toFixed(0)} s)`)
}

/** Pool host only: download into QVAC's cache without loading (it may not fit this laptop alone). */
async function fetchPoolModel() {
  const pm = poolModel()
  const started = Date.now()
  let last = -1
  const file = await downloadAsset({
    assetSrc: pm.src,
    onProgress: (p) => {
      const pct = Math.floor(p.percentage)
      if (pct !== last && pct % 2 === 0) {
        last = pct
        console.log(`  ${pm.label}: ${pct}% (${(p.downloaded / 1e9).toFixed(1)}/${(p.total / 1e9).toFixed(1)} GB)`)
      }
    }
  })
  console.log(`✓ ${pm.label} cached at ${file} (${((Date.now() - started) / 1000).toFixed(0)} s)`)
}

try {
  await fetchLocalModel()
  if (withPool) await fetchPoolModel()
  console.log(withPool ? 'All models cached.' : 'Local model cached. (Pool host: also run `npm run setup -- --pool`.)')
} catch (error) {
  console.error('✖ setup failed:', error)
  process.exitCode = 1
} finally {
  await close()
}
