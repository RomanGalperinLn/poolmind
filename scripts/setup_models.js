// Downloads (via QVAC's P2P model registry) and caches every model PoolMind needs,
// so the app runs with Wi-Fi off afterwards.
//   node scripts/setup_models.js            # local models + default translation (es)
//   node scripts/setup_models.js --pool     # also the pool model (only needed on the pool host, i.e. the MacBook)
//   POOL_MODEL=qwen2.5-14b node scripts/setup_models.js --pool   # the backup pool model
//   node scripts/setup_models.js --langs es,zh,fr
import { loadModel, unloadModel, downloadAsset, close } from '@qvac/sdk'
import { LOCAL_LLM, STT, EMBEDDER, VAD, TRANSLATION_TARGETS, poolModel } from '../server/models.js'

const args = process.argv.slice(2)
const withPool = args.includes('--pool')
const langsArg = args[args.indexOf('--langs') + 1]
const langs = args.includes('--langs') && langsArg ? langsArg.split(',') : ['es']

async function fetchModel(label, modelSrc, modelConfig = {}) {
  let last = -1
  const started = Date.now()
  const modelId = await loadModel({
    modelSrc,
    modelConfig,
    onProgress: (p) => {
      const pct = Math.floor(p.percentage)
      if (pct !== last && pct % 5 === 0) {
        last = pct
        console.log(`  ${label}: ${pct}% (${(p.downloaded / 1e6).toFixed(0)}/${(p.total / 1e6).toFixed(0)} MB)`)
      }
    }
  })
  await unloadModel({ modelId })
  console.log(`✓ ${label} ready (${((Date.now() - started) / 1000).toFixed(0)} s)`)
}

try {
  await fetchModel(LOCAL_LLM.label, LOCAL_LLM.src)
  await fetchModel(STT.label, STT.src, { vadModelSrc: VAD, audio_format: 'f32le', language: 'en' })
  await fetchModel(EMBEDDER.label, EMBEDDER.src)
  for (const lang of langs) {
    const t = TRANSLATION_TARGETS[lang]
    if (!t) throw new Error(`No translation model for "${lang}"`)
    await fetchModel(`Bergamot en→${lang}`, t.src, { engine: 'Bergamot', from: 'en', to: lang })
  }
  if (withPool) {
    // Pool host only: download into QVAC's cache without loading (it may not fit this laptop alone).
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
  console.log('All models cached.')
} catch (error) {
  console.error('✖ setup failed:', error)
  process.exitCode = 1
} finally {
  await close()
}
