// PoolMind UI: microphone capture → captions, Quick/Deep questions, live pool status.
const $ = (sel) => document.querySelector(sel)
const els = {
  netBadge: $('#netBadge'),
  recordBtn: $('#recordBtn'),
  recordLabel: $('#recordLabel'),
  meterFill: $('#meterFill'),
  sttInfo: $('#sttInfo'),
  captions: $('#captions'),
  captionsHead: $('.captions-head'),
  transHead: $('#transHead'),
  langSelect: $('#langSelect'),
  notesInput: $('#notesInput'),
  notesBtn: $('#notesBtn'),
  fileInput: $('#fileInput'),
  clearBtn: $('#clearBtn'),
  askForm: $('#askForm'),
  question: $('#question'),
  answers: $('#answers'),
  quickSub: $('#quickSub'),
  deepSub: $('#deepSub'),
  deepBtn: $('button.deep'),
  poolState: $('#poolState'),
  poolMessage: $('#poolMessage'),
  poolMembers: $('#poolMembers'),
  poolFit: $('#poolFit')
}

const SAMPLE_RATE = 16000
const ASK_TIMEOUT_MS = 180_000
let status = null
let languagesFilled = false

// ---------- helpers ----------
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}
/** Minimal, safe formatting for model output: **bold**, `code` and $math$ as code. */
function formatAnswer(text) {
  return escapeHtml(text)
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\$\$?([^$\n]+?)\$\$?/g, '<code>$1</code>')
}
/** Pool JSON comes from other machines: force numbers before they reach innerHTML. */
function num(value, digits) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '?'
  return digits == null ? String(n) : n.toFixed(digits)
}
function el(tag, className, html) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (html !== undefined) node.innerHTML = html
  return node
}

// ---------- live events ----------
// Caption events that arrive while the transcript is being (re)loaded; replayed on top of it.
let transcriptBuffer = null

function applyCaptionEvent(event) {
  if (event.type === 'caption') addCaption(event.segment, event.ms, event.audioSeconds)
  else if (event.type === 'translation') setCaptionTranslation(event)
  else if (event.type === 'cleared') resetCaptions()
}

function connectEvents() {
  const source = new EventSource('/api/events')
  // Fires on the first connect and after every automatic reconnect: resync captions missed meanwhile.
  source.onopen = () => loadTranscript()
  source.onmessage = (msg) => {
    const event = JSON.parse(msg.data)
    if (event.type === 'status') return renderStatus(event)
    transcriptBuffer?.push(event)
    applyCaptionEvent(event)
  }
}

// ---------- status ----------
function renderStatus(s) {
  status = s
  // Network badge
  if (s.internet === false) {
    els.netBadge.textContent = 'Offline · no internet'
    els.netBadge.className = 'badge offline'
  } else if (s.internet === true) {
    els.netBadge.textContent = 'Internet on · not used for AI'
    els.netBadge.className = 'badge'
  }
  // Recording availability
  if (!recorder.active) {
    const sttReady = s.local.stt === 'ready'
    els.recordBtn.disabled = !sttReady
    els.recordLabel.textContent = sttReady ? 'Record' : s.local.stt === 'error' ? 'Speech model failed' : 'Loading models…'
  }
  els.quickSub.textContent = s.local.llm === 'ready' ? `This laptop · ${s.local.models.llm}` : 'Loading local model…'
  // Languages
  if (!languagesFilled) {
    for (const [code, label] of Object.entries(s.languages)) els.langSelect.append(new Option(label, code))
    els.langSelect.value = s.translation.lang
    languagesFilled = true
    applyTranslationLayout()
  }
  const t = s.translation
  const langName = s.languages[t.lang] || ''
  els.transHead.textContent = t.state === 'loading' ? `${langName} (loading model…)` : t.state === 'error' ? `${langName} (unavailable)` : langName
  renderPool(s.pool)
}

function renderPool(pool) {
  const host = pool.host
  const ready = pool.ready
  const stateName = !pool.reachable ? 'unreachable' : host?.state ?? 'unknown'
  els.poolState.textContent = { ready: 'Ready', loading: 'Loading', discovering: 'Finding laptops', starting: 'Starting', down: 'Down', unreachable: 'Unreachable' }[stateName] ?? stateName
  els.poolState.className = `pill ${stateName}`
  els.poolMessage.textContent = ready
    ? `${host.message}${host.transport ? ` · ${host.transport}` : ''}${host.lastTokensPerSecond ? ` · last answer ${num(host.lastTokensPerSecond)} tok/s` : ''}`
    : pool.error || host?.message || ''

  // Deep button tells you where the answer will come from before you press it.
  if (ready) {
    els.deepSub.textContent = `Pool · ${host.members.length <= 3 ? host.members.map((x) => String(x.name)).join(' + ') : `${host.members.length} laptops`} · ${String(host.model.label)}`
    els.deepBtn.classList.remove('down')
  } else {
    els.deepSub.textContent = 'Pool unavailable → answers on this laptop'
    els.deepBtn.classList.add('down')
  }

  els.poolMembers.replaceChildren()
  const members = host?.members ?? []
  if (!members.length) {
    els.poolMembers.append(el('p', 'muted small', pool.reachable ? 'Waiting for laptops to join…' : `No pool host at ${escapeHtml(String(pool.url))}. Start one with <code>npm run pool</code>.`))
  }
  const nLayers = Number(host?.model?.nLayers) || 0
  const slots = nLayers + 1
  for (const m of members) {
    const online = pool.reachable && m.online
    const card = el('div', `member${online ? '' : ' offline'}`)
    card.append(el('div', 'name', `<span class="status-dot"></span>${escapeHtml(String(m.name))}`))
    const mem = m.usableGB != null ? `≈${num(m.usableGB)} GB usable` : m.freeMemoryGB != null ? `${num(m.freeMemoryGB)} / ${num(m.totalMemoryGB)} GB GPU free` : m.totalMemoryGB ? `${num(m.totalMemoryGB)} GB RAM` : ''
    card.append(el('div', 'sub', `${m.role === 'host' ? 'Pool host' : 'Worker'} · ${escapeHtml(String(m.device ?? ''))}${mem ? ` · ${mem}` : ''}${online ? '' : ' · <b>offline</b>'}`))
    if (m.first != null || m.output) {
      const first = Number(m.first)
      const last = Number(m.last)
      const count = (m.first != null ? last - first + 1 : 0) + (m.output ? 1 : 0)
      const start = m.first != null ? first : nLayers
      const bar = el('div', 'layerbar')
      const slice = el('div', 'slice')
      slice.style.left = `${(start / slots) * 100}%`
      slice.style.width = `${(count / slots) * 100}%`
      bar.append(slice)
      bar.title = `Holds ${count} of ${slots} layers`
      card.append(bar)
      const range = m.first != null ? `Layers ${num(first)}–${num(last)}` : ''
      card.append(el('div', 'layers', `${range}${m.output ? `${range ? ' + ' : ''}output` : ''} <span class="muted">of ${num(nLayers)}</span>`))
    } else {
      card.append(el('div', 'sub', online ? 'No layers assigned yet' : 'Left the pool — its layers are not available'))
    }
    els.poolMembers.append(card)
  }
  renderFit(host, members)
}

function renderFit(host, members) {
  const size = Number(host?.model?.sizeGB)
  const total = members.reduce((n, m) => n + (Number(m.weight) || 0), 0)
  if (!Number.isFinite(size) || !(total > 0)) {
    els.poolFit.replaceChildren()
    return
  }
  // Usable memory per laptop: GPU budget where known (Metal / discovered device), else RAM.
  const rows = members.map((m) => ({
    name: String(m.name),
    share: (size * (Number(m.weight) || 0)) / total,
    usable: Number(m.usableGB) || Number(m.freeMemoryGB) || Number(m.totalMemoryGB) || 0,
    note: String(m.usableNote || (m.freeMemoryGB != null ? 'GPU free' : 'RAM'))
  }))
  const largest = rows.reduce((best, r) => (r.usable > best.usable ? r : best), rows[0])
  const scale = Math.max(size, ...rows.map((r) => r.usable), 1)
  const bar = (fill, cls, back = 0) =>
    `<div class="bar">${back ? `<div class="usable" style="width:${(back / scale) * 100}%"></div>` : ''}<div class="${cls}" style="width:${(fill / scale) * 100}%"></div></div>`
  const verdict =
    largest.usable && size > largest.usable
      ? `Too big for any one laptop here (largest: ${escapeHtml(largest.name)}, ≈${largest.usable.toFixed(1)} GB usable) — it only runs pooled.`
      : largest.usable
        ? `${escapeHtml(largest.name)} could hold it alone (≈${largest.usable.toFixed(1)} GB usable); the pool shares the load.`
        : ''
  els.poolFit.innerHTML = `
    <div><b>${escapeHtml(String(host.model.label))}</b>: <b>${num(size)} GB</b> of weights. ${verdict}</div>
    <div class="bars">
      <span>Whole model</span>${bar(size, 'model')}<span class="num">${size.toFixed(1)} GB</span>
      ${rows
        .map(
          (r) =>
            `<span>${escapeHtml(r.name)}</span>${bar(r.share, 'share', r.usable)}<span class="num">${r.share.toFixed(1)} of ${r.usable ? `≈${r.usable.toFixed(1)}` : '?'} GB</span>`
        )
        .join('')}
    </div>
    <div class="muted small">Green: the weights each laptop holds (plus its share of the context cache). Grey: its usable memory (${rows.map((r) => `${escapeHtml(r.name)}: ${escapeHtml(r.note)}`).join('; ')}).</div>`
}

// ---------- captions ----------
const captionNodes = new Map()
function resetCaptions() {
  captionNodes.clear()
  els.captions.replaceChildren(el('li', 'empty', 'Press <b>Record</b> and speak, or add notes below. Captions appear here.'))
}
function addCaption(segment, ms, audioSeconds) {
  if (captionNodes.has(segment.id)) return
  els.captions.querySelector('.empty')?.remove()
  const li = el('li')
  li.dataset.id = segment.id
  li.append(el('div', 'en', `<span class="id">#${num(segment.id)}</span>${escapeHtml(segment.text)}`))
  const tr = el('div', `tr${segment.translation ? '' : ' pending'}`, segment.translation ? escapeHtml(segment.translation) : els.langSelect.value === 'off' ? '' : 'translating…')
  li.append(tr)
  els.captions.append(li)
  captionNodes.set(segment.id, tr)
  els.captions.scrollTop = els.captions.scrollHeight
  if (ms != null && audioSeconds) els.sttInfo.textContent = `Last caption: ${audioSeconds.toFixed(1)} s of audio in ${ms} ms`
}
function setCaptionTranslation({ id, lang, text, error }) {
  // A translation still in flight when the user switched language belongs to the old language.
  if (lang && lang !== els.langSelect.value) return
  const node = captionNodes.get(id)
  if (!node) return
  node.classList.remove('pending')
  node.textContent = error ? `(translation failed: ${error})` : text
}
function applyTranslationLayout() {
  const off = els.langSelect.value === 'off'
  els.captions.classList.toggle('no-trans', off)
  els.captionsHead.classList.toggle('no-trans', off)
}
els.langSelect.addEventListener('change', async () => {
  applyTranslationLayout()
  await fetch('/api/lang', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lang: els.langSelect.value }) })
})

async function loadTranscript() {
  const buffered = []
  transcriptBuffer = buffered
  try {
    const res = await fetch('/api/transcript')
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const { segments } = await res.json()
    resetCaptions()
    for (const s of segments) addCaption(s)
    // Live events that raced the fetch; addCaption skips ids the transcript already had.
    for (const event of buffered) applyCaptionEvent(event)
    if (els.sttInfo.textContent.startsWith('Could not load transcript')) els.sttInfo.textContent = ''
  } catch (error) {
    els.sttInfo.textContent = `Could not load transcript: ${error.message}`
  } finally {
    if (transcriptBuffer === buffered) transcriptBuffer = null
  }
}

// ---------- audio upload (sequential, keeps caption order) ----------
let sendQueue = Promise.resolve()
function sendPcm(samples) {
  sendQueue = sendQueue.then(async () => {
    try {
      const res = await fetch('/api/audio', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: samples.buffer })
      if (!res.ok) els.sttInfo.textContent = `Transcription error: ${(await res.json()).error}`
    } catch (error) {
      els.sttInfo.textContent = `Transcription error: ${error.message}`
    }
  })
  return sendQueue
}

function resample(input, fromRate) {
  if (fromRate === SAMPLE_RATE) return input
  const ratio = fromRate / SAMPLE_RATE
  const out = new Float32Array(Math.floor(input.length / ratio))
  for (let i = 0; i < out.length; i++) {
    const x = i * ratio
    const i0 = Math.floor(x)
    const i1 = Math.min(i0 + 1, input.length - 1)
    out[i] = input[i0] + (input[i1] - input[i0]) * (x - i0)
  }
  return out
}

// ---------- energy-based segmenter ----------
// Chunks end at a pause (so words are not cut in half) or after 10 s of continuous speech.
const FRAME = 1600 // 100 ms at 16 kHz

function createSegmenter(onChunk, onLevel = () => {}) {
  let chunk = []
  let chunkSamples = 0
  let speech = false
  let silentFrames = 0
  let noise = 0.005

  function flush() {
    if (speech && chunkSamples > SAMPLE_RATE * 0.5) {
      const out = new Float32Array(chunkSamples)
      let o = 0
      for (const f of chunk) {
        out.set(f, o)
        o += f.length
      }
      onChunk(out)
    }
    chunk = []
    chunkSamples = 0
    speech = false
    silentFrames = 0
  }

  function push(frame) {
    let sum = 0
    for (const v of frame) sum += v * v
    const rms = Math.sqrt(sum / frame.length)
    onLevel(rms)
    const isSpeech = rms > Math.max(0.012, noise * 2.5)
    if (!isSpeech) noise = noise * 0.95 + rms * 0.05
    chunk.push(frame)
    chunkSamples += frame.length
    if (isSpeech) {
      speech = true
      silentFrames = 0
    } else {
      silentFrames++
    }
    if (!speech) {
      // Keep only a short pre-roll while nobody is talking.
      while (chunk.length > 3) chunkSamples -= chunk.shift().length
      return
    }
    const seconds = chunkSamples / SAMPLE_RATE
    if ((silentFrames >= 6 && seconds >= 1.2) || seconds >= 10) flush()
  }

  return { push, flush }
}

// ---------- microphone ----------
const recorder = { active: false, ctx: null, stream: null, node: null, pending: new Float32Array(0), segmenter: null }

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  process(inputs) { const ch = inputs[0][0]; if (ch) this.port.postMessage(ch.slice(0)); return true }
}
registerProcessor('tap', Tap)`

async function startRecording() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
  let ctx = null
  try {
    let source
    try {
      ctx = new AudioContext({ sampleRate: SAMPLE_RATE })
      source = ctx.createMediaStreamSource(stream)
    } catch {
      // Firefox refuses to connect a mic to a context whose rate differs from the device's;
      // fall back to the default rate and let onAudio resample.
      await ctx?.close().catch(() => {})
      ctx = new AudioContext()
      source = ctx.createMediaStreamSource(stream)
    }
    const workletUrl = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }))
    try {
      await ctx.audioWorklet.addModule(workletUrl)
    } finally {
      URL.revokeObjectURL(workletUrl)
    }
    const node = new AudioWorkletNode(ctx, 'tap')
    const rate = ctx.sampleRate
    node.port.onmessage = (e) => onAudio(resample(e.data, rate))
    source.connect(node)
    // Browsers only pull audio through nodes that reach the destination; mute it so nothing plays.
    const mute = ctx.createGain()
    mute.gain.value = 0
    node.connect(mute).connect(ctx.destination)
    await ctx.resume()
    const segmenter = createSegmenter(sendPcm, (rms) => (els.meterFill.style.width = `${Math.min(100, rms * 900)}%`))
    Object.assign(recorder, { active: true, ctx, stream, node, pending: new Float32Array(0), segmenter })
  } catch (error) {
    stream.getTracks().forEach((t) => t.stop())
    await ctx?.close().catch(() => {})
    throw error
  }
  els.recordBtn.classList.add('on')
  els.recordLabel.textContent = 'Stop'
}

function stopRecording() {
  recorder.segmenter?.flush()
  recorder.node?.disconnect()
  recorder.stream?.getTracks().forEach((t) => t.stop())
  recorder.ctx?.close()
  recorder.active = false
  els.recordBtn.classList.remove('on')
  els.recordLabel.textContent = 'Record'
  els.meterFill.style.width = '0'
}

function onAudio(samples) {
  const merged = new Float32Array(recorder.pending.length + samples.length)
  merged.set(recorder.pending)
  merged.set(samples, recorder.pending.length)
  let offset = 0
  for (; offset + FRAME <= merged.length; offset += FRAME) recorder.segmenter.push(merged.subarray(offset, offset + FRAME).slice())
  recorder.pending = merged.slice(offset)
}

els.recordBtn.addEventListener('click', async () => {
  if (recorder.active) return stopRecording()
  try {
    await startRecording()
  } catch (error) {
    els.sttInfo.textContent = `Microphone unavailable: ${error.message}`
  }
})

// ---------- audio file → same pipeline ----------
els.fileInput.addEventListener('change', async () => {
  const file = els.fileInput.files[0]
  if (!file) return
  els.sttInfo.textContent = `Decoding ${file.name}…`
  try {
    const decodeCtx = new AudioContext()
    let decoded
    try {
      decoded = await decodeCtx.decodeAudioData(await file.arrayBuffer())
    } finally {
      decodeCtx.close().catch(() => {})
    }
    const offline = new OfflineAudioContext(1, Math.ceil(decoded.duration * SAMPLE_RATE), SAMPLE_RATE)
    const src = offline.createBufferSource()
    src.buffer = decoded
    src.connect(offline.destination)
    src.start()
    const pcm = (await offline.startRendering()).getChannelData(0)
    const chunks = []
    const segmenter = createSegmenter((c) => chunks.push(c))
    for (let o = 0; o + FRAME <= pcm.length; o += FRAME) segmenter.push(pcm.slice(o, o + FRAME))
    segmenter.flush()
    for (let i = 0; i < chunks.length; i++) {
      els.sttInfo.textContent = `Transcribing ${file.name}: part ${i + 1} of ${chunks.length}…`
      await sendPcm(chunks[i])
    }
    els.sttInfo.textContent = `Transcribed ${file.name} (${decoded.duration.toFixed(0)} s)`
  } catch (error) {
    els.sttInfo.textContent = `Could not read audio file: ${error.message}`
  }
  els.fileInput.value = ''
})

els.notesBtn.addEventListener('click', async () => {
  const text = els.notesInput.value.trim()
  if (!text) return
  await fetch('/api/notes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) })
  els.notesInput.value = ''
})
els.clearBtn.addEventListener('click', () => fetch('/api/transcript/clear', { method: 'POST' }))

// ---------- questions ----------
els.question.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    els.askForm.requestSubmit(els.askForm.querySelector('button.quick'))
  }
})

els.askForm.addEventListener('submit', async (e) => {
  e.preventDefault()
  const mode = e.submitter?.dataset.mode || 'quick'
  const question = els.question.value.trim()
  if (!question) return
  const buttons = els.askForm.querySelectorAll('button')
  buttons.forEach((b) => (b.disabled = true))

  const card = el('li', 'answer')
  card.append(el('div', 'q', escapeHtml(question)))
  const where = el('div', 'where', `<span class="chip ${mode === 'deep' ? 'pool' : 'local'}">${mode === 'deep' ? 'Deep' : 'Quick'}…</span>`)
  const fallback = el('div', 'fallback')
  fallback.hidden = true
  const body = el('div', 'text streaming')
  card.append(where, fallback, body)
  els.answers.prepend(card)

  let text = ''
  let label = ''
  let whereKind = mode === 'deep' ? 'pool' : 'local'
  let finished = false // saw `done` or `error`; otherwise the stream was cut short
  const setChip = (note) =>
    (where.innerHTML = `<span class="chip ${escapeHtml(String(whereKind))}">${escapeHtml(String(label || (mode === 'deep' ? 'Deep' : 'Quick')))}</span><span class="muted">${escapeHtml(note)}</span>`)
  const showError = (message) => {
    body.append(el('div', 'err', `Error: ${escapeHtml(message)}`))
    setChip('failed')
  }
  // Never leave the Quick/Deep buttons disabled if the server or pool hangs.
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, ASK_TIMEOUT_MS)
  try {
    const res = await fetch('/api/ask', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question, mode }), signal: controller.signal })
    if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`)
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let i
      while ((i = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, i)
        buffer = buffer.slice(i + 2)
        if (!raw.startsWith('data: ')) continue
        const ev = JSON.parse(raw.slice(6))
        if (ev.type === 'meta') {
          label = ev.label
          whereKind = ev.where
          setChip('')
          if (ev.fallback) {
            fallback.hidden = false
            fallback.textContent = `Pool unavailable — answered locally (${ev.fallback})`
          }
        } else if (ev.type === 'context') {
          highlightSegments(ev.used)
        } else if (ev.type === 'token') {
          text += ev.text
          body.innerHTML = formatAnswer(text)
        } else if (ev.type === 'reset') {
          text = ''
          body.innerHTML = ''
        } else if (ev.type === 'done') {
          finished = true
          if (ev.label) label = ev.label
          // JSON turns NaN into null, so check every number the server sends.
          const stats = []
          if (Number.isFinite(ev.tokensPerSecond)) stats.push(`${ev.tokensPerSecond.toFixed(1)} tok/s`)
          if (Number.isFinite(ev.firstTokenMs)) stats.push(`first token ${(ev.firstTokenMs / 1000).toFixed(1)} s`)
          if (Number.isFinite(ev.ms)) stats.push(`${(ev.ms / 1000).toFixed(1)} s total`)
          setChip(stats.join(' · '))
        } else if (ev.type === 'error') {
          finished = true
          showError(String(ev.message))
        }
      }
    }
    if (!finished) showError('Answer interrupted — the connection closed before the answer finished.')
  } catch (error) {
    showError(timedOut ? `No answer after ${ASK_TIMEOUT_MS / 1000} s — gave up.` : error.message)
  } finally {
    clearTimeout(timer)
    body.classList.remove('streaming')
    buttons.forEach((b) => (b.disabled = false))
  }
})

function highlightSegments(ids) {
  for (const id of ids) {
    const li = els.captions.querySelector(`li[data-id="${id}"]`)
    if (!li) continue
    li.classList.add('flash')
    setTimeout(() => li.classList.remove('flash'), 2500)
  }
}

// The transcript is loaded from EventSource `open`, so a failed first fetch is retried on reconnect.
connectEvents()
