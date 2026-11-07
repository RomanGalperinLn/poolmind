// PoolMind UI: chat (Quick on this laptop, Deep on the pooled model) + live pool dashboard.
const $ = (sel) => document.querySelector(sel)
const els = {
  netBadge: $('#netBadge'),
  scroller: $('#scroller'),
  empty: $('#empty'),
  messages: $('#messages'),
  composer: $('#composer'),
  question: $('#question'),
  quickSub: $('#quickSub'),
  deepSub: $('#deepSub'),
  deepBtn: $('button.deep'),
  dash: $('.dash'),
  poolHeadline: $('#poolHeadline'),
  poolModel: $('#poolModel'),
  poolState: $('#poolState'),
  poolMessage: $('#poolMessage'),
  poolTransport: $('#poolTransport'),
  poolToggle: $('#poolToggle'),
  refreshBtn: $('#refreshBtn'),
  layerSummary: $('#layerSummary'),
  layerMap: $('#layerMap'),
  layerLegend: $('#layerLegend'),
  layerSource: $('#layerSource'),
  members: $('#members'),
  membersCount: $('#membersCount'),
  fit: $('#fit'),
  lastDeep: $('#lastDeep')
}

const CHAT_TIMEOUT_MS = 180_000
const POOL_POLL_MS = 2_000
const POOL_FETCH_TIMEOUT_MS = 5_000
const HISTORY_TURNS = 6
const MEMBER_COLOURS = 4 // .m0 … .m3 in style.css
const COMPOSER_MAX_PX = 240

// ---------- helpers ----------
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}
/** Minimal, safe formatting for model output: **bold**, `code` and $math$ as code. */
/**
 * Models often answer in LaTeX despite being asked not to. Turn the common commands into plain text
 * (no maths library: the page must work offline) before formatting.
 */
function delatex(text) {
  let t = text
  for (let i = 0; i < 3; i++) t = t.replace(/\\[dt]?frac\{([^{}]*)\}\{([^{}]*)\}/g, '($1)/($2)') // nested fracs
  t = t.replace(/\((\w+)\)\/\((\w+)\)/g, '$1/$2') // (3)/(5) → 3/5
  t = t.replace(/\\(?:text|mathrm|mathbf|operatorname|boxed)\{([^{}]*)\}/g, '$1')
  t = t.replace(/\\sqrt\{([^{}]*)\}/g, '√($1)')
  const symbols = { times: '×', cdot: '·', div: '÷', le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', pm: '±', infty: '∞', to: '→', rightarrow: '→', Rightarrow: '⇒', cap: '∩', cup: '∪', sum: 'Σ', prod: 'Π', alpha: 'α', beta: 'β', mu: 'μ', sigma: 'σ', lambda: 'λ', pi: 'π', theta: 'θ', ldots: '…', dots: '…' }
  t = t.replace(/\\([A-Za-z]+)\b/g, (m, name) => symbols[name] ?? (/^(left|right|displaystyle|quad|qquad|,|;)$/.test(name) ? '' : m))
  t = t.replace(/\\[(\[]|\\[)\]]/g, '') // \( \) \[ \]
  return t
}

function formatAnswer(text) {
  return escapeHtml(delatex(text))
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\$\$\s*([\s\S]+?)\s*\$\$/g, '<code class="math">$1</code>')
    .replace(/\$([^$\n]+?)\$/g, '<code>$1</code>')
}
/** A finite number or null — for anything from the API that feeds maths or styles. */
function finite(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}
/** API values are forced to numbers before they reach innerHTML. */
function num(value, digits) {
  const n = finite(value)
  if (n === null) return '?'
  return digits == null ? String(n) : n.toFixed(digits)
}
function el(tag, className, html) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (html !== undefined) node.innerHTML = html
  return node
}
const pct = (part, whole) => `${Math.max(0, Math.min(100, (part / whole) * 100))}%`

// ---------- pool dashboard ----------
const STATE_LABELS = { ready: 'Ready', loading: 'Loading', discovering: 'Finding laptops', starting: 'Starting', down: 'Down', unreachable: 'Unreachable' }
/** The large status line at the top of the pool panel, and its accent colour, per pool state. */
const STATE_HEADLINES = {
  ready: 'Connected',
  loading: 'Loading model…',
  discovering: 'Finding laptops…',
  starting: 'Connecting…',
  down: 'Unavailable',
  unreachable: 'Unavailable',
  unknown: 'Checking…'
}
const STATE_TONES = { ready: 'ok', loading: 'warn', discovering: 'warn', starting: 'warn', down: 'bad', unreachable: 'bad', unknown: 'idle' }
const BACKENDS = new Set(['Metal', 'CUDA', 'CPU'])

let lastPoolJson = ''
let poolSeq = 0

async function refreshPool() {
  const seq = ++poolSeq
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), POOL_FETCH_TIMEOUT_MS)
  try {
    const res = await fetch('/api/pool', { cache: 'no-store', signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const text = await res.text()
    if (seq !== poolSeq) return // a newer request already rendered
    const pool = JSON.parse(text)
    if (text === lastPoolJson) return
    lastPoolJson = text
    els.dash.classList.remove('stale')
    renderPool(pool)
  } catch (error) {
    if (seq !== poolSeq) return
    lastPoolJson = ''
    renderAppUnreachable(error.name === 'AbortError' ? 'no reply' : error.message)
  } finally {
    clearTimeout(timer)
  }
}

async function pollPool() {
  await refreshPool()
  setTimeout(pollPool, POOL_POLL_MS)
}

function renderAppUnreachable(reason) {
  setPill('unreachable')
  els.poolMessage.textContent = `Cannot reach the PoolMind app on this laptop (${reason}). Retrying every ${POOL_POLL_MS / 1000} s.`
  els.poolTransport.textContent = ''
  els.dash.classList.add('stale')
  setDeepButton(null)
}

function setPill(state) {
  const key = Object.hasOwn(STATE_LABELS, state) ? state : 'unknown'
  els.poolState.textContent = STATE_LABELS[key] ?? String(state ?? 'Unknown')
  els.poolState.className = `pill ${key}`
  // role="status": only touch it when the state changes, or screen readers re-announce every poll
  if (els.poolHeadline.textContent !== STATE_HEADLINES[key]) els.poolHeadline.textContent = STATE_HEADLINES[key]
  els.dash.dataset.tone = STATE_TONES[key]
}

function renderPool(pool) {
  renderNetwork(pool.internet)
  const members = Array.isArray(pool.members) ? pool.members : []
  const model = pool.model && typeof pool.model === 'object' ? pool.model : null

  setPill(pool.reachable === false ? 'unreachable' : pool.state)
  els.poolMessage.innerHTML = `${escapeHtml(pool.message ?? '')}${pool.error && !pool.ready ? `<span class="err">${escapeHtml(pool.error)}</span>` : ''}`
  els.poolTransport.textContent = pool.transport ? `Transport: ${pool.transport}` : ''
  renderModelLine(model)

  const local = pool.local ?? {}
  els.quickSub.textContent = `This laptop · QVAC · ${local.ready ? String(local.model ?? '') : `${String(local.state ?? 'starting')}…`}`
  setDeepButton(pool.ready ? { members, model } : null)

  renderLayerMap(model, members, pool.layerSource)
  renderMembers(model, members)
  renderFit(model, members)
  renderLastDeep(pool.lastDeep)
}

function renderModelLine(model) {
  if (!model) {
    els.poolModel.textContent = 'No model loaded yet'
    return
  }
  const parts = [String(model.label ?? 'Pool model')]
  const nLayers = finite(model.nLayers)
  const size = finite(model.sizeGB)
  if (nLayers !== null) parts.push(`${num(nLayers)} layers`)
  if (size !== null) parts.push(`${num(size, 1)} GB`)
  els.poolModel.textContent = parts.join(' · ')
}

function renderNetwork(internet) {
  if (internet === false) {
    els.netBadge.textContent = 'Offline · no internet'
    els.netBadge.className = 'badge offline'
  } else if (internet === true) {
    els.netBadge.textContent = 'Internet on · not used for AI'
    els.netBadge.className = 'badge'
  } else {
    els.netBadge.textContent = 'Checking network…'
    els.netBadge.className = 'badge'
  }
}

/** The Deep button says where the answer will come from before you press it. */
function setDeepButton(ready) {
  if (ready) {
    const names = ready.members.map((m) => String(m.name)).join(' + ')
    els.deepSub.textContent = `Pool · ${names}${ready.model ? ` · ${String(ready.model.label)}` : ''}`
    els.deepBtn.classList.remove('down')
  } else {
    els.deepSub.textContent = 'Pool unavailable → answers on this laptop'
    els.deepBtn.classList.add('down')
  }
}

/** Layer slots a member holds, as contiguous [start, end] runs (slot nLayers = output layer). */
function memberRuns(m, nLayers) {
  const runs = []
  const first = finite(m.first)
  const last = finite(m.last)
  if (first !== null && last !== null && last >= first) runs.push([Math.max(0, first), Math.min(nLayers - 1, last)])
  if (m.output) {
    const prev = runs.at(-1)
    if (prev && prev[1] === nLayers - 1) prev[1] = nLayers
    else runs.push([nLayers, nLayers])
  }
  return runs
}

function rangeText(m) {
  const first = finite(m.first)
  const last = finite(m.last)
  const layers = first === null || last === null ? '' : first === last ? `${first}` : `${first}–${last}`
  if (!m.output) return layers || 'none'
  return layers ? `${layers} + out` : 'out'
}

const colourClass = (i) => `m${i % MEMBER_COLOURS}`

function renderLayerMap(model, members, layerSource) {
  const nLayers = finite(model?.nLayers)
  els.layerMap.replaceChildren()
  els.layerLegend.replaceChildren()
  if (!nLayers || nLayers < 1) {
    els.layerSummary.textContent = 'No model loaded yet.'
    els.layerSource.textContent = ''
    return
  }
  const slots = nLayers + 1
  els.layerSummary.textContent = `${String(model.label)}: ${nLayers} transformer layers + 1 output layer. Each laptop holds a contiguous slice.`

  const bar = el('div', 'layerbar')
  members.forEach((m, i) => {
    for (const [start, end] of memberRuns(m, nLayers)) {
      const label = `${String(m.name)} · ${rangeText(m)}`
      const seg = el('div', `seg ${colourClass(i)}${m.online ? '' : ' offline'}`)
      seg.style.left = pct(start, slots)
      seg.style.width = pct(end - start + 1, slots)
      seg.title = `${label}${m.online ? '' : ' (offline)'}`
      seg.append(el('span', 'visually-hidden', escapeHtml(label)))
      bar.append(seg)
    }
  })
  const axis = el('div', 'axis', `<span>layer 0</span><span>layer ${num(nLayers - 1)} · output</span>`)
  els.layerMap.append(bar, axis)

  members.forEach((m, i) => {
    const li = el('li', m.online ? '' : 'offline')
    li.innerHTML = `<span class="swatch ${colourClass(i)}${m.online ? '' : ' offline'}"></span><b>${escapeHtml(m.name)}</b> <span class="range">${escapeHtml(rangeText(m))}</span>${m.online ? '' : ' <span class="tag bad">offline</span>'}`
    els.layerLegend.append(li)
  })
  els.layerSource.textContent = layerSource === 'log' ? "Layer ranges from the engine's load log." : 'Layer ranges from the configured split.'
}

function renderMembers(model, members) {
  els.members.replaceChildren()
  const online = members.filter((m) => m.online).length
  els.membersCount.textContent = members.length ? `${online} of ${members.length} online` : ''
  if (!members.length) {
    els.members.append(el('p', 'empty-note', 'No laptops have joined the pool yet.'))
    return
  }
  const nLayers = finite(model?.nLayers)
  members.forEach((m, i) => {
    const row = el('article', `member ${colourClass(i)}${m.online ? '' : ' offline'}`)
    const backend = BACKENDS.has(m.backend) ? m.backend : '?'
    const first = finite(m.first)
    const last = finite(m.last)
    const count = finite(m.layerCount)
    let layers = 'none'
    if (first !== null && last !== null) layers = `${num(first)}–${num(last)}${m.output ? ' + out' : ''}`
    else if (m.output) layers = 'output only'
    const of = count !== null && nLayers ? `${num(count)} of ${num(nLayers + 1)} layers` : ''

    row.append(
      el(
        'div',
        'row-main',
        `<span class="status-dot" title="${m.online ? 'Online' : 'Offline'}"></span>` +
          `<h3>${escapeHtml(m.name)}</h3><span class="role">${m.role === 'host' ? 'Pool host' : 'Worker'}</span>` +
          `<span class="layers num" title="Layers held">${escapeHtml(layers)}</span>`
      ),
      el(
        'div',
        'row-sub',
        `<span class="device">${m.device ? `${escapeHtml(m.device)}` : 'Unknown device'}</span><span class="tag backend">${escapeHtml(backend)}</span>` +
          `<span class="of num">${of}</span>`
      )
    )
    if (!m.online) row.append(el('div', 'offline-note', 'Offline: its layers are missing from the pool'))

    // Thin bar: how much of this laptop's usable memory its slice takes.
    const slice = finite(m.sliceGB)
    const usable = finite(m.usableGB)
    const meter = el('div', 'membar')
    if (slice !== null && usable !== null && usable > 0) {
      const fill = el('div', 'fill')
      fill.style.width = pct(slice, usable)
      meter.append(fill)
      meter.title = `Slice uses ${num(Math.round((slice / usable) * 100))}% of usable memory`
    }
    const sliceText =
      slice !== null
        ? `<span class="num">${num(slice, 1)} GB</span> ${m.sliceSource === 'log' ? 'measured' : 'estimated'}`
        : 'Slice size unknown'
    const usableText =
      usable !== null
        ? `of <span class="num">${num(usable, 1)} GB</span> usable${m.usableNote ? ` <span class="note">· ${escapeHtml(m.usableNote)}</span>` : ''}`
        : 'usable memory not reported'
    row.append(meter, el('div', 'memcap', `<span>${sliceText}</span><span>${usableText}</span>`))
    els.members.append(row)
  })
}

function renderFit(model, members) {
  const size = finite(model?.sizeGB)
  if (size === null || size <= 0) {
    els.fit.innerHTML = '<p class="soft small">Model size not known yet.</p>'
    return
  }
  const label = escapeHtml(model.label ?? 'the model')
  const rows = members.map((m, i) => ({ name: String(m.name), usable: finite(m.usableGB), cls: colourClass(i), online: m.online }))
  const known = rows.filter((r) => r.usable !== null && r.usable > 0)
  let verdict = 'Usable memory has not been reported yet.'
  if (known.length) {
    const best = known.reduce((a, b) => (b.usable > a.usable ? b : a))
    verdict =
      size > best.usable
        ? `No single laptop here can hold ${label} (${num(size, 1)} GB); the pool can.`
        : `${escapeHtml(best.name)} could hold it alone; the pool shares the load.`
  }
  const scale = Math.max(size, ...known.map((r) => r.usable))
  const marker = `<i class="marker" style="left:${pct(size, scale)}"></i>`
  const bar = (value, cls, withMarker) =>
    `<div class="bar">${value !== null ? `<div class="fill ${cls}" style="width:${pct(value, scale)}"></div>` : ''}${withMarker ? marker : ''}</div>`
  els.fit.innerHTML = `
    <div class="bars">
      <span class="name">Whole model</span>${bar(size, 'model', false)}<span class="num">${num(size, 1)} GB</span>
      ${rows
        .map(
          (r) =>
            `<span class="name">${escapeHtml(r.name)}</span>${bar(r.usable, r.cls, true)}<span class="num">${r.usable !== null ? `${num(r.usable, 1)} GB` : '?'}</span>`
        )
        .join('')}
    </div>
    <p class="verdict">${verdict}</p>
    <p class="soft small">Laptop bars show usable memory; the dashed line marks the whole model (${num(size, 1)} GB).</p>`
}

function renderLastDeep(lastDeep) {
  const tps = finite(lastDeep?.tokensPerSecond)
  if (!lastDeep || tps === null) {
    els.lastDeep.innerHTML = '<p class="soft small">No Deep answer yet. Ask something in Deep mode to measure the pool.</p>'
    return
  }
  const first = finite(lastDeep.firstTokenMs)
  const at = finite(lastDeep.at)
  els.lastDeep.innerHTML = `
    <div class="stat"><b>${num(tps, 1)}</b><span>tokens / s</span></div>
    ${first !== null ? `<div class="stat"><b>${num(first / 1000, 1)}<small> s</small></b><span>to first token</span></div>` : ''}
    ${at !== null ? `<p class="at">Answered at ${escapeHtml(new Date(at).toLocaleTimeString())}</p>` : ''}`
}

// Manual refresh; the 2 s poll keeps running on its own.
els.refreshBtn.addEventListener('click', async () => {
  els.refreshBtn.disabled = true
  els.refreshBtn.textContent = 'Checking…'
  lastPoolJson = '' // re-render even if nothing changed, so the click visibly does something
  await refreshPool()
  els.refreshBtn.disabled = false
  els.refreshBtn.textContent = 'Refresh status'
})

// On narrow screens the pool details collapse under the status ring.
els.poolToggle.addEventListener('click', () => {
  const open = els.dash.classList.toggle('open')
  els.poolToggle.setAttribute('aria-expanded', String(open))
  els.poolToggle.textContent = open ? 'Hide laptops & layers' : 'Show laptops & layers'
})

// ---------- chat ----------
/** Completed {role, content} turns, oldest first; the last HISTORY_TURNS go with each request. */
// Kept per mode so Quick never sees (and copies) the pool's answer to the same question.
const history = { quick: [], deep: [] }
let busy = false

function scrollToEnd(force) {
  const box = els.scroller
  if (force || box.scrollHeight - box.scrollTop - box.clientHeight < 80) box.scrollTop = box.scrollHeight
}

/** The composer grows with its text up to COMPOSER_MAX_PX, then scrolls. */
function autosize() {
  const box = els.question
  box.style.height = 'auto'
  box.style.height = `${Math.min(box.scrollHeight, COMPOSER_MAX_PX)}px`
}
els.question.addEventListener('input', autosize)

// Example prompts fill the composer; you still choose Quick or Deep.
for (const button of document.querySelectorAll('.prompt')) {
  button.addEventListener('click', () => {
    els.question.value = button.dataset.prompt ?? ''
    autosize()
    els.question.focus()
  })
}

els.question.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    if (!busy) els.composer.requestSubmit(els.deepBtn)
  }
})

els.composer.addEventListener('submit', (e) => {
  e.preventDefault()
  const mode = e.submitter?.dataset.mode === 'quick' ? 'quick' : 'deep'
  const question = els.question.value.trim()
  if (!question || busy) return
  els.question.value = ''
  autosize()
  ask(question, mode)
})

function createAnswerCard(question, mode) {
  els.empty.hidden = true
  els.messages.append(el('li', 'msg user', `<div class="bubble">${escapeHtml(question)}</div>`))
  const card = el('li', 'msg answer')
  const fallback = el('div', 'fallback')
  fallback.hidden = true
  const body = el('div', 'text streaming')
  const meta = el('div', 'answer-meta')
  const chip = el('span', `chip ${mode === 'deep' ? 'pool' : 'local'}`, mode === 'deep' ? 'Deep · connecting…' : 'Quick · connecting…')
  const stats = el('div', 'stats')
  meta.append(chip, stats)
  card.append(fallback, body, meta)
  els.messages.append(card)
  scrollToEnd(true)
  return { chip, fallback, body, stats }
}

async function ask(question, mode) {
  busy = true
  const buttons = els.composer.querySelectorAll('button')
  buttons.forEach((b) => (b.disabled = true))
  const ui = createAnswerCard(question, mode)
  const sentHistory = history[mode].slice(-HISTORY_TURNS)

  let text = ''
  let finished = false // saw `done` or `error`; otherwise the stream was cut short
  let succeeded = false
  const showError = (message) => {
    ui.body.after(el('div', 'err', `Error: ${escapeHtml(message)}`))
    ui.chip.classList.add('failed')
  }
  const handle = (ev) => {
    if (ev.type === 'meta') {
      ui.chip.className = `chip ${ev.where === 'pool' ? 'pool' : 'local'}`
      ui.chip.textContent = String(ev.label ?? (ev.where === 'pool' ? 'Pool' : 'This laptop'))
      ui.fallback.hidden = !ev.fallback
      if (ev.fallback) ui.fallback.textContent = `Pool unavailable — answered locally (${String(ev.fallback)})`
    } else if (ev.type === 'token') {
      text += String(ev.text ?? '')
      ui.body.innerHTML = formatAnswer(text)
      scrollToEnd(false)
    } else if (ev.type === 'reset') {
      text = ''
      ui.body.innerHTML = ''
    } else if (ev.type === 'done') {
      finished = true
      succeeded = true
      if (ev.label) ui.chip.textContent = String(ev.label)
      // JSON turns NaN into null, so check every number the server sends.
      const parts = []
      const tps = finite(ev.tokensPerSecond)
      const firstMs = finite(ev.firstTokenMs)
      const ms = finite(ev.ms)
      if (tps !== null) parts.push(`<b>${num(tps, 1)}</b> tok/s`)
      if (firstMs !== null) parts.push(`first token <b>${num(firstMs / 1000, 1)} s</b>`)
      if (ms !== null) parts.push(`total <b>${num(ms / 1000, 1)} s</b>`)
      ui.stats.innerHTML = parts.join('<span class="sep">·</span>')
    } else if (ev.type === 'error') {
      finished = true
      showError(String(ev.message ?? 'unknown error'))
    }
  }

  // Never leave the Quick/Deep buttons disabled if the server or pool hangs.
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, CHAT_TIMEOUT_MS)
  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, mode, history: sentHistory }),
      signal: controller.signal
    })
    if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`)
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
      let i
      while ((i = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, i)
        buffer = buffer.slice(i + 2)
        if (!raw.startsWith('data: ')) continue
        let ev
        try {
          ev = JSON.parse(raw.slice(6))
        } catch {
          continue // a malformed event must not kill the rest of the answer
        }
        handle(ev)
      }
    }
    if (!finished) showError('Answer interrupted — the connection closed before the answer finished.')
  } catch (error) {
    showError(timedOut ? `No answer after ${CHAT_TIMEOUT_MS / 1000} s — gave up.` : error.message)
  } finally {
    clearTimeout(timer)
    ui.body.classList.remove('streaming')
    if (!text) ui.body.remove()
    if (succeeded && text.trim()) history[mode].push({ role: 'user', content: question }, { role: 'assistant', content: text })
    busy = false
    buttons.forEach((b) => (b.disabled = false))
    scrollToEnd(false)
    if (mode === 'deep') refreshPool() // pick up lastDeep without waiting for the next poll
  }
}

pollPool()
