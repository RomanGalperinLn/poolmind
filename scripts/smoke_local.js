// Quick offline check of the QVAC local model (Quick mode / Deep fallback). Run with Wi-Fi off after setup.
//   npm run smoke              # load the local model and stream one answer
//   npm run smoke -- --pool    # also print the pool coordinator's status (read-only; a down pool only warns)
// Exits non-zero if the local model fails to load or answer.
import { close } from '@qvac/sdk'
import { initLocalModel, localState, localComplete, localModelLabel } from '../server/qvac.js'
import { loadPoolConfig, apiToken } from '../server/poolConfig.js'

const QUESTION = 'In one sentence, why is the sky blue?'

async function checkLocal() {
  await initLocalModel()
  console.log('local state:', localState)
  if (localState.state !== 'ready') throw new Error(`${localModelLabel} not ready: ${localState.error ?? localState.state}`)
  console.log(`Q: ${QUESTION}`)
  process.stdout.write(`${localModelLabel}: `)
  let streamed = ''
  const answer = await localComplete([{ role: 'user', content: QUESTION }], (t) => {
    streamed += t
    process.stdout.write(t)
  })
  if (!streamed.trim() && !answer.text?.trim()) throw new Error('Local model returned an empty answer')
  console.log(`\n${answer.tokensPerSecond.toFixed(1)} tok/s · first token ${answer.firstTokenMs ?? '—'} ms · total ${answer.ms} ms`)
}

function layers(member) {
  if (member.first == null) return member.output ? 'output only' : 'no layers yet'
  return `layers ${member.first}–${member.last}${member.output ? ' + output' : ''}`
}

/** Read-only: print the coordinator's state and who holds which layers. Never throws. */
async function checkPool() {
  const { poolUrl } = loadPoolConfig()
  const token = apiToken()
  try {
    const res = await fetch(`${poolUrl}/pool/status`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(3000)
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}${res.status === 401 ? ' (POOL_SECRET differs from the pool host)' : ''}`)
    const status = await res.json()
    console.log(`\npool ${poolUrl}: ${status.state} — ${status.message}`)
    if (status.model) console.log(`  model: ${status.model.label} (${status.model.sizeGB} GB, ${status.model.nLayers} layers)`)
    for (const m of status.members ?? []) {
      const where = m.online === false ? 'offline' : `${m.device ?? '?'}`
      console.log(`  - ${m.name} [${m.role}, ${where}]: ${layers(m)}${m.sliceGB != null ? ` · ${m.sliceGB} GB` : ''}`)
    }
    if (!status.members?.length) console.log('  (no members yet)')
  } catch (error) {
    console.warn(`\n⚠ pool ${poolUrl} not reachable: ${error.message} — Deep would fall back to the local model.`)
  }
}

try {
  await checkLocal()
  if (process.argv.slice(2).includes('--pool')) await checkPool()
} catch (error) {
  console.error('✖', error)
  process.exitCode = 1
} finally {
  await close()
}
