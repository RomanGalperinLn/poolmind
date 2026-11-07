// Transcript segment store with embedding-based retrieval (QVAC embeddings, in memory).
import { embedTexts, embedderReady } from './qvac.js'

const segments = [] // { id, t, text, translation, vec }
let nextId = 1

// Short transcripts fit in the prompt whole; retrieval only kicks in once they don't.
const WHOLE_TRANSCRIPT_CHARS = 2500
const TOP_K = 5

export function addSegment(text, t = Date.now()) {
  const segment = { id: nextId++, t, text, translation: null, vec: null }
  segments.push(segment)
  if (embedderReady()) {
    embedTexts([text])
      .then(([vec]) => (segment.vec = vec))
      .catch((error) => console.error('embed failed:', error.message))
  }
  return segment
}

export function setTranslation(id, translation) {
  const segment = segments.find((s) => s.id === id)
  if (segment) segment.translation = translation
}

export function allSegments() {
  return segments.map(({ vec, ...rest }) => ({ ...rest, embedded: Boolean(vec) }))
}

export function clearSegments() {
  segments.length = 0
}

function cosine(a, b) {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1)
}

/**
 * Transcript context for a question: the whole transcript if short, otherwise the most
 * similar segments (plus the latest one, since students usually ask about what was just said).
 * @returns {Promise<{text: string, used: number[], method: 'none' | 'whole' | 'retrieval'}>}
 */
export async function contextFor(question) {
  if (!segments.length) return { text: '', used: [], method: 'none' }
  const total = segments.reduce((n, s) => n + s.text.length, 0)
  if (total <= WHOLE_TRANSCRIPT_CHARS || !embedderReady()) {
    const picked = takeLatestWithin(WHOLE_TRANSCRIPT_CHARS)
    return { text: format(picked), used: picked.map((s) => s.id), method: 'whole' }
  }
  let qvec
  try {
    ;[qvec] = await embedTexts([question])
  } catch (error) {
    console.error('question embedding failed, using latest transcript instead:', error.message)
    const picked = takeLatestWithin(WHOLE_TRANSCRIPT_CHARS)
    return { text: format(picked), used: picked.map((s) => s.id), method: 'whole' }
  }
  const scored = segments.filter((s) => s.vec).map((s) => ({ s, score: cosine(qvec, s.vec) }))
  scored.sort((a, b) => b.score - a.score)
  const picked = new Set(scored.slice(0, TOP_K).map((x) => x.s))
  picked.add(segments[segments.length - 1])
  const ordered = [...picked].sort((a, b) => a.id - b.id)
  return { text: format(ordered), used: ordered.map((s) => s.id), method: 'retrieval' }
}

function takeLatestWithin(chars) {
  const picked = []
  let n = 0
  for (let i = segments.length - 1; i >= 0 && n + segments[i].text.length <= chars; i--) {
    picked.unshift(segments[i])
    n += segments[i].text.length
  }
  return picked
}

function format(list) {
  return list.map((s) => `[${s.id}] ${s.text}`).join('\n')
}
