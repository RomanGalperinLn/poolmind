// Downloads (via QVAC's P2P model registry) and caches every model PoolMind needs,
// so the app runs with Wi-Fi off afterwards.
//   node scripts/setup_models.js            # local models + default translation (es)
//   node scripts/setup_models.js --pool     # also the pool model (only needed on the pool host)
//   node scripts/setup_models.js --langs es,zh,fr
import { loadModel, unloadModel, close } from '@qvac/sdk'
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
    const pm = poolModel()
    // Load on CPU only to cache the file; the real pool load splits it across machines.
    await fetchModel(pm.label, pm.src, { device: 'cpu', ctx_size: 512 })
  }
  console.log('All models cached.')
} catch (error) {
  console.error('✖ setup failed:', error)
  process.exitCode = 1
} finally {
  await close()
}
