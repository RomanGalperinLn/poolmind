// End-to-end check of the on-device QVAC features (run with Wi-Fi off after setup).
//   node scripts/smoke_local.js [speech.wav]
// The WAV must be 16 kHz mono, 16-bit PCM or 32-bit float. Without an argument, macOS synthesises
// a test sentence with `say`; other systems skip speech-to-text and test the rest on a fixed text.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { close } from '@qvac/sdk'
import { initLocalModels, transcribePcm, translateText, embedTexts, localComplete, loadState } from '../server/qvac.js'

const SAMPLE_TEXT = 'Today we derive the gradient of the cross entropy loss with respect to the logits. The result is the softmax output minus the one hot label.'

/** Float32 little-endian samples from a 16 kHz mono WAV (16-bit PCM is converted). */
function readWavAsFloat32(file) {
  const buf = fs.readFileSync(file)
  let format = null
  let offset = 12
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ') {
      format = { tag: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) }
    } else if (id === 'data') {
      const data = buf.subarray(body, body + size)
      if (!format || format.channels !== 1 || format.rate !== 16000) throw new Error(`${file}: need 16 kHz mono WAV, got ${JSON.stringify(format)}`)
      if (format.bits === 32) return data // float32 (tag 3, or WAVE_FORMAT_EXTENSIBLE from afconvert)
      if (format.bits !== 16) throw new Error(`${file}: need 16-bit PCM or 32-bit float samples`)
      const out = Buffer.alloc((data.length / 2) * 4)
      for (let i = 0; i < data.length / 2; i++) out.writeFloatLE(data.readInt16LE(i * 2) / 32768, i * 4)
      return out
    }
    offset = body + size + (size % 2)
  }
  throw new Error('No data chunk in WAV')
}

let wav = process.argv[2]
if (!wav && process.platform === 'darwin') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poolmind-'))
  const aiff = path.join(dir, 'speech.aiff')
  wav = path.join(dir, 'speech.wav')
  execFileSync('say', ['-o', aiff, SAMPLE_TEXT])
  execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEF32@16000', '-c', '1', aiff, wav])
} else if (!wav) {
  console.log('ℹ Skipping speech-to-text: no WAV given and speech synthesis (`say`) is macOS-only.')
  console.log('  To test STT too: npm run smoke -- path\\to\\speech.wav   (16 kHz mono WAV)')
}

try {
  await initLocalModels()
  console.log('load state:', loadState)
  let text = SAMPLE_TEXT
  if (wav) {
    const pcm = readWavAsFloat32(wav)
    const result = await transcribePcm(pcm)
    text = result.text
    console.log(`STT (${result.ms} ms, ${(pcm.length / 4 / 16000).toFixed(1)} s audio):`, text)
  } else {
    console.log('STT skipped; using sample text:', text)
  }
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
