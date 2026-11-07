// End-to-end check of the on-device QVAC features (run with Wi-Fi off after setup).
//   node scripts/smoke_local.js [speech.wav]
// Without an argument it synthesises a test sentence with macOS `say`.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { close } from '@qvac/sdk'
import { initLocalModels, transcribePcm, translateText, embedTexts, localComplete, loadState } from '../server/qvac.js'

/** Extract float32 samples from a 16 kHz mono float WAV (the format afconvert writes below). */
function readFloatWav(file) {
  const buf = fs.readFileSync(file)
  let offset = 12
  while (offset < buf.length) {
    const id = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    if (id === 'data') return buf.subarray(offset + 8, offset + 8 + size)
    offset += 8 + size + (size % 2)
  }
  throw new Error('No data chunk in WAV')
}

let wav = process.argv[2]
if (!wav) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poolmind-'))
  const aiff = path.join(dir, 'speech.aiff')
  wav = path.join(dir, 'speech.wav')
  execFileSync('say', ['-o', aiff, 'Today we derive the gradient of the cross entropy loss with respect to the logits. The result is the softmax output minus the one hot label.'])
  execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEF32@16000', '-c', '1', aiff, wav])
}

try {
  await initLocalModels()
  console.log('load state:', loadState)
  const pcm = readFloatWav(wav)
  const { text, ms } = await transcribePcm(pcm)
  console.log(`STT (${ms} ms, ${(pcm.length / 4 / 16000).toFixed(1)} s audio):`, text)
  console.log('ES:', await translateText(text, 'es'))
  const [vec] = await embedTexts([text])
  console.log('embedding dims:', vec.length)
  process.stdout.write('LLM: ')
  const answer = await localComplete(
    [
      { role: 'system', content: `Lecture transcript:\n${text}` },
      { role: 'user', content: 'In one sentence, what is the gradient of cross entropy w.r.t. the logits?' }
    ],
    (t) => process.stdout.write(t)
  )
  console.log(`\n${answer.tokensPerSecond.toFixed(1)} tok/s`)
} catch (error) {
  console.error('✖', error)
  process.exitCode = 1
} finally {
  await close()
}
