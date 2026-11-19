import { basename } from 'node:path'
import { hashText, readText, rel, walkMarkdownFiles } from './utils.js'

function compact(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/```[\s\S]*?```/g, ' ').replace(/[\s\p{P}\p{S}_]+/gu, '')
}
function ngrams(value, n = 2) {
  const s = compact(value)
  const set = new Set()
  if (!s) return set
  if (s.length <= n) { set.add(s); return set }
  for (let i = 0; i <= s.length - n; i++) set.add(s.slice(i, i+n))
  return set
}
function coverage(a, b) {
  if (!a.size) return 0
  let hits = 0
  for (const item of a) if (b.has(item)) hits += 1
  return hits / a.size
}
function titleOf(text, path) {
  return (text.match(/^#\s+(.+)$/m)?.[1] || basename(path, '.md')).trim()
}

export function scanKnowledgeCorpus(config, paths) {
  const pages = []
  for (const path of walkMarkdownFiles(paths.KNOWLEDGE)) {
    if (basename(path) === '知识模板.md') continue
    const text = readText(path)
    pages.push({ path, relative: rel(config.vaultPath, path), title: titleOf(text, path), text, hash: hashText(text) })
  }
  const fingerprint = hashText(pages.map(p => `${p.relative}:${p.hash}`).sort().join('\n'))
  return { pages, fingerprint }
}

function score(candidate, page) {
  const query = `${candidate.topic || ''}${candidate.statement || ''}`
  const q2 = ngrams(query,2), q3 = ngrams(query,3)
  const t2 = ngrams(page.title,2), b2 = ngrams(page.text,2), b3 = ngrams(page.text,3)
  const topic = compact(candidate.topic || '')
  const bonus = topic && (compact(page.title).includes(topic) || compact(page.text).includes(topic)) ? .12 : 0
  return Math.min(1, coverage(q2,t2)*.45 + coverage(q2,b2)*.3 + coverage(q3,b3)*.25 + bonus)
}

export function retrieveWithMetadata(config, candidate, corpus) {
  const scored = corpus.pages.map(page => ({ ...page, score: score(candidate,page) }))
    .sort((a,b) => b.score-a.score || a.relative.localeCompare(b.relative,'zh-CN'))
  const fullCorpus=corpus.pages.length<=config.smallCorpusBroadLimit
  const selected = fullCorpus
    ? scored
    : scored.filter(p => p.score >= config.retrievalMinScore).slice(0, config.retrievalTopK)
  const pages=selected.map(p => ({ ...p, promptText: p.text.slice(0, config.maxKnowledgeCharsPerPage), content_truncated:p.text.length>config.maxKnowledgeCharsPerPage }))
  return {pages,metadata:{
    total_knowledge_pages:corpus.pages.length,
    scanned_or_retrieved_pages:pages.length,
    retrieval_mode:fullCorpus?'full_corpus':'top_k',
    corpus_complete:pages.length===corpus.pages.length,
    page_content_complete:pages.every(p=>!p.content_truncated),
    truncated_pages:pages.filter(p=>p.content_truncated).map(p=>p.relative),
  }}
}

// Preserve the array API for existing consumers; relation uses the explicit
// result with coverage metadata, never inferring an empty corpus from zero hits.
export function retrieve(config,candidate,corpus){return retrieveWithMetadata(config,candidate,corpus).pages}
