// PoolMind app (runs on every laptop): local QVAC features, Quick/Deep router, web UI.
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { close } from '@qvac/sdk'
import { initLocalModels, transcribePcm, translateText, loadState, localModelLabel } from './qvac.js'
import { addSegment, setTranslation, allSegments, clearSegments } from './rag.js'
import { startPolling, poolSnapshot } from './pool.js'
import { ask } from './router.js'
import { TRANSLATION_TARGETS, STT, EMBEDDER } from './models.js'

const PORT = Number(process.env.PORT || 3000)
const HOST = process.env.HOST || '127.0.0.1'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const app = express()
app.use(express.json({ limit: '1mb' }))
// Block other websites open in the same browser from driving this API (CSRF / DNS rebinding).
app.use((req, res, next) => {
  const hostOk = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.get('host') || '') || HOST !== '127.0.0.1'
  const origin = req.get('origin')
  const originOk = !origin || origin === `http://${req.get('host')}`
  if (!hostOk || (req.method !== 'GET' && !originOk)) return res.status(403).json({ error: 'forbidden origin' })
  next()
})
app.use(express.static(path.join(root, 'web')))

// ---- Server-sent events: captions, translations, status --------------------------------
const listeners = new Set()
function broadcast(event) {
  const line = `data: ${JSON.stringify(event)}\n\n`
  for (const res of listeners) res.write(line)
}
app.get('/api/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  res.flushHeaders()
  res.write(`data: ${JSON.stringify({ type: 'status', ...statusPayload() })}\n\n`)
  listeners.add(res)
  req.on('close', () => listeners.delete(res))
})

// ---- Internet check (for the Offline badge; a bare TCP connect, no data sent) ----------
let internet = null
function checkInternet() {
  const socket = net.connect({ host: '1.1.1.1', port: 443 })
  const done = (up) => {
    internet = up
    socket.destroy()
  }
  socket.setTimeout(1500, () => done(false))
  socket.once('connect', () => done(true))
  socket.once('error', () => done(false))
}
checkInternet()
setInterval(checkInternet, 10000).unref()

let targetLang = process.env.LANG_TARGET || 'es'
const translationState = { lang: targetLang, state: 'idle', error: null }

function statusPayload() {
  return {
    local: { ...loadState, models: { llm: localModelLabel, stt: STT.label, embedder: EMBEDDER.label } },
    pool: poolSnapshot(),
    internet,
    translation: translationState,
    languages: Object.fromEntries(Object.entries(TRANSLATION_TARGETS).map(([k, v]) => [k, v.label])),
    machine: { name: os.hostname().replace(/\.local$/, ''), ramGB: Math.round(os.totalmem() / 1024 ** 3) }
  }
}
app.get('/api/status', (_req, res) => res.json(statusPayload()))
setInterval(() => broadcast({ type: 'status', ...statusPayload() }), 2000).unref()

// ---- Audio → captions → translation --------------------------------------------------
async function translateSegment(segment) {
  const lang = targetLang
  if (lang === 'off') return
  try {
    const translation = await translateText(segment.text, lang)
    setTranslation(segment.id, translation)
    broadcast({ type: 'translation', id: segment.id, lang, text: translation })
  } catch (error) {
    broadcast({ type: 'translation', id: segment.id, lang, error: error.message })
  }
}

app.post('/api/audio', express.raw({ type: 'application/octet-stream', limit: '20mb' }), async (req, res) => {
  if (!req.body?.length || req.body.length % 4 !== 0) return res.status(400).json({ error: 'expected float32 PCM' })
  try {
    const { text, ms } = await transcribePcm(req.body)
    // Whisper emits markers like [BLANK_AUDIO] or (music) for non-speech; keep real parentheticals.
    const clean = text.replace(/\[[^\]]*\]/g, '').replace(/\((?:music|applause|laughter|silence|inaudible|noise|coughs?|background[^)]*)\)/gi, '').trim()
    if (!clean) return res.json({ ok: true, text: '', ms })
    const segment = addSegment(clean)
    broadcast({ type: 'caption', segment: { id: segment.id, t: segment.t, text: segment.text }, ms, audioSeconds: req.body.length / 4 / 16000 })
    translateSegment(segment)
    res.json({ ok: true, id: segment.id, text: clean, ms })
  } catch (error) {
    console.error('transcribe failed:', error)
    res.status(500).json({ error: error.message })
  }
})

// Typed or pasted lecture notes go into the same transcript store (handy without a mic).
app.post('/api/notes', async (req, res) => {
  const text = String(req.body?.text || '').trim()
  if (!text) return res.status(400).json({ error: 'text required' })
  const sentences = (text.match(/[^.!?\n]+[.!?]?/g)?.map((s) => s.trim()).filter(Boolean) ?? [text]).flatMap((s) => s.match(/.{1,300}(\s|$)/gs) ?? [s])
  const chunks = []
  for (const sentence of sentences) {
    const last = chunks[chunks.length - 1]
    if (last && last.length + sentence.length < 300) chunks[chunks.length - 1] = `${last} ${sentence}`
    else chunks.push(sentence)
  }
  for (const chunk of chunks) {
    const segment = addSegment(chunk)
    broadcast({ type: 'caption', segment: { id: segment.id, t: segment.t, text: segment.text }, source: 'notes' })
    translateSegment(segment)
  }
  res.json({ ok: true, added: chunks.length })
})

app.get('/api/transcript', (_req, res) => res.json({ segments: allSegments() }))
app.post('/api/transcript/clear', (_req, res) => {
  clearSegments()
  broadcast({ type: 'cleared' })
  res.json({ ok: true })
})

app.post('/api/lang', async (req, res) => {
  const lang = String(req.body?.lang || '')
  if (lang !== 'off' && !TRANSLATION_TARGETS[lang]) return res.status(400).json({ error: 'unsupported language' })
  targetLang = lang
  Object.assign(translationState, { lang, state: lang === 'off' ? 'idle' : 'loading', error: null })
  res.json({ ok: true })
  if (lang === 'off') return
  try {
    await translateText('Hello.', lang) // loads (and, first time online, downloads) the model
    if (targetLang === lang) translationState.state = 'ready'
  } catch (error) {
    if (targetLang === lang) Object.assign(translationState, { state: 'error', error: error.message })
  }
})

// ---- Questions ---------------------------------------------------------------------
app.post('/api/ask', async (req, res) => {
  const question = String(req.body?.question || '').trim().slice(0, 1500) // must fit the 4k local context with the transcript
  const mode = req.body?.mode === 'deep' ? 'deep' : 'quick'
  if (!question) return res.status(400).json({ error: 'question required' })
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  res.flushHeaders()
  const emit = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`)
  try {
    await ask({ question, mode }, emit)
  } catch (error) {
    console.error('ask failed:', error)
    emit({ type: 'error', message: error.message })
  }
  res.end()
})

// ---- Start ---------------------------------------------------------------------------
app.listen(PORT, HOST, (error) => {
  // Express 5 reports listen errors (e.g. port in use) here instead of throwing.
  if (error) {
    console.error(`✖ Cannot listen on ${HOST}:${PORT} (${error.code}) — is PoolMind already running? Set PORT to use another port.`)
    process.exit(1)
  }
  console.log(`PoolMind on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`)
})
startPolling()
initLocalModels().then(() => {
  if (targetLang !== 'off') translateText('Hello.', targetLang).then(() => (translationState.state = 'ready'), (e) => Object.assign(translationState, { state: 'error', error: e.message }))
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await close().catch(() => {})
    process.exit(0)
  })
}
