import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DEFAULTS } from '../dist/config.js'
import { newReviewEntry, saveReview } from '../dist/governance-store.js'
import { knownLogPaths, processLog } from '../dist/ingest.js'
import { scanKnowledgeCorpus } from '../dist/retrieval.js'
import { sourceAuditFingerprint } from '../dist/source-reconciliation.js'
import { archiveTransaction, beginTransaction, recoverTransactions } from '../dist/version-history.js'
import { ensureRuntimeDirectories, hashText, pathsFor, readStableSourceSnapshot, readText, resolveLogContext, writeJsonAtomic, writeTextAtomic } from '../dist/utils.js'

const governance = { extraction: '提取', relation: '关系', plan: '计划', validation: '校验' }

function fixture(logText = '项目负责人提交审批申请，评审委员会审批。', sourceRemovalGraceMs = 1000) {
  const vaultPath = mkdtempSync(join(tmpdir(), 'knowledge-source-removal-'))
  const config = { ...DEFAULTS, vaultPath, stableReadAttempts: 2, stableReadIntervalMs: 1, sourceRemovalGraceMs }
  const paths = pathsFor(config)
  ensureRuntimeDirectories(paths)
  mkdirSync(paths.KNOWLEDGE, { recursive: true })
  const log = join(paths.PROJECTS, '示例项目', '日志', '2026-10-07.md')
  mkdirSync(join(paths.PROJECTS, '示例项目', '日志'), { recursive: true })
  writeFileSync(log, logText)
  writeFileSync(join(paths.PROJECTS, '示例项目', '项目概况.md'), '该项目设有评审委员会。')
  const context = resolveLogContext(config, paths, log)
  const statePath = join(paths.RUNTIME, 'ingest', hashText(context.logRelative) + '.json')
  return { config, paths, log, context, statePath, logText }
}

function knowledge(refs) {
  return `---\ntype: knowledge\n---\n# 审批流程\n\n## 核心内容\n\n项目负责人提交审批申请，评审委员会审批。\n\n## 来源与证据\n${refs.map(ref => `- [[${ref}]]`).join('\n')}\n`
}

function addPage(f, refs = [f.context.logRelative]) {
  const relative = '01Knowledge/审批流程.md'
  const path = join(f.paths.KNOWLEDGE, '审批流程.md')
  const text = knowledge(refs)
  writeFileSync(path, text)
  return { relative, path, text }
}

function checkpoint(f, snapshot, sourceAuditHash) {
  const state = {
    schema_version: '2.0', source_log: f.context.logRelative,
    fingerprint: hashText(JSON.stringify([snapshot.logHash, snapshot.projectOverviewHash, governance])),
    status: 'completed', candidates: [], extraction_completed: true, next_candidate: 0, results: [],
    source_audit_pending: false, source_audit_fingerprint: sourceAuditHash, source_audit_results: [],
  }
  writeJsonAtomic(f.statePath, state)
  return state
}

async function passEmptyGrace(f) {
  assert.equal((await processLog({}, f.config, f.paths, governance, null, f.log)).status, 'waiting_source_removal')
  const waiting = JSON.parse(readText(f.statePath))
  waiting.source_empty_since = new Date(Date.now() - 10_000).toISOString()
  writeJsonAtomic(f.statePath, waiting)
}

function historyRecords(paths) {
  return readdirSync(paths.HISTORY)
    .filter(name => /^\d{4}-\d{2}-\d{2}$/u.test(name))
    .flatMap(day => readdirSync(join(paths.HISTORY, day)).filter(name => name.endsWith('.json'))
      .map(name => JSON.parse(readText(join(paths.HISTORY, day, name)))))
}

test('a legacy completed empty-log checkpoint is reaudited, archived, and remains idempotent', async () => {
  const f = fixture('')
  const page = addPage(f)
  const snapshot = await readStableSourceSnapshot(f.config, f.context)
  const legacy = checkpoint(f, snapshot, 'legacy-empty-source-review')
  legacy.completed_at = new Date(Date.now() - 10_000).toISOString()
  legacy.source_audit_results = [{ target: page.relative, status: 'manual_review', reason: '来源日志已清空，需要人工核对知识是否仍有其他来源支持' }]
  writeJsonAtomic(f.statePath, legacy)

  await processLog({}, f.config, f.paths, governance, null, f.log)
  assert.equal(existsSync(page.path), false)
  const state = JSON.parse(readText(f.statePath))
  assert.equal(state.status, 'completed')
  assert.deepEqual(state.source_audit_results.map(item => item.status), ['committed'])
  const records = historyRecords(f.paths)
  assert.equal(records.length, 1)
  assert.equal(records[0].action, 'ARCHIVE_KNOWLEDGE')
  assert.equal(records[0].status, 'committed')
  assert.equal(readText(resolve(f.config.vaultPath, ...records[0].archived_path.split('/'))), page.text)
  assert.equal(readText(f.log), '')

  await processLog({}, f.config, f.paths, governance, null, f.log)
  assert.equal(historyRecords(f.paths).length, 1)
})

test('an obsolete deferred review closes after its sole-source page was archived', async () => {
  const f=fixture(''),page=addPage(f)
  await passEmptyGrace(f)
  await processLog({},f.config,f.paths,governance,null,f.log)
  assert.equal(existsSync(page.path),false)
  const record={review_id:randomUUID(),status:'pending',decision:'defer',decision_note:'',
    target:page.relative,source_log:f.context.logRelative,
    candidate:{topic:'审批流程',statement:'此前的修订建议'},
    relation:{relation:'content_refinement',primary_target:page.relative},
    plan:{action:'MANUAL_REVIEW',target:page.relative},
    validation:{verdict:'manual_review',risk_flags:['旧草案未通过校验']},
    current_target_content:page.text,created_at:new Date().toISOString(),last_seen_at:new Date().toISOString()}
  const entry=saveReview(f.paths,newReviewEntry(f.paths,record),record)
  assert.equal(JSON.parse(readText(entry.jsonPath)).status,'pending')
  await processLog({},f.config,f.paths,governance,null,f.log)
  const resolved=JSON.parse(readText(entry.jsonPath))
  assert.equal(resolved.status,'resolved')
  assert.equal(resolved.decision,'defer')
  assert.equal(resolved.final_action,'ARCHIVE_KNOWLEDGE')
  assert.equal(existsSync(page.path),false)
  assert.equal(historyRecords(f.paths).length,1)
})

test('deferring an old proposal does not preserve knowledge after its only log is emptied',async()=>{
  const f=fixture(''),page=addPage(f)
  const record={review_id:randomUUID(),status:'pending',decision:'defer',decision_note:'',
    target:page.relative,source_log:f.context.logRelative,
    candidate:{topic:'审批流程',statement:'较早的知识修订建议'},
    relation:{relation:'content_refinement',primary_target:page.relative},
    plan:{action:'MANUAL_REVIEW',target:page.relative},
    validation:{verdict:'manual_review',risk_flags:['需要进一步核对']},
    current_target_content:page.text,created_at:new Date().toISOString(),last_seen_at:new Date().toISOString()}
  const entry=saveReview(f.paths,newReviewEntry(f.paths,record),record)
  await passEmptyGrace(f)
  await processLog({},f.config,f.paths,governance,null,f.log)
  assert.equal(existsSync(page.path),false)
  const resolved=JSON.parse(readText(entry.jsonPath))
  assert.equal(resolved.status,'resolved')
  assert.equal(resolved.decision,'defer')
  assert.equal(resolved.final_action,'ARCHIVE_KNOWLEDGE')
  assert.equal(historyRecords(f.paths).length,1)
})

for (const revision of ['empty', 'missing']) {
  test(`a transient ${revision} source restored during grace does not retire knowledge`, async () => {
    const f = fixture()
    const page = addPage(f)
    const original = await readStableSourceSnapshot(f.config, f.context)
    checkpoint(f, original, sourceAuditFingerprint(original, scanKnowledgeCorpus(f.config, f.paths)))
    if (revision === 'empty') writeFileSync(f.log, '')
    else unlinkSync(f.log)

    const first = await processLog({}, f.config, f.paths, governance, null, f.log)
    assert.equal(first.status, 'waiting_source_removal')
    assert.equal(readText(page.path), page.text)
    writeFileSync(f.log, f.logText)

    await processLog({}, f.config, f.paths, governance, null, f.log)
    assert.equal(JSON.parse(readText(f.statePath)).status, 'completed')
    assert.equal(readText(page.path), page.text)
    assert.equal(historyRecords(f.paths).length, 0)
  })
}

test('a missing entire log is discovered from a live citation and archived after grace', async () => {
  const f = fixture()
  const page = addPage(f)
  unlinkSync(f.log)
  assert.ok(knownLogPaths(f.config, f.paths).includes(f.log))
  assert.equal((await processLog({}, f.config, f.paths, governance, null, f.log)).status, 'waiting_source_removal')
  const waiting = JSON.parse(readText(f.statePath))
  waiting.source_missing_since = new Date(Date.now() - 10_000).toISOString()
  writeJsonAtomic(f.statePath, waiting)

  await processLog({}, f.config, f.paths, governance, null, f.log)
  assert.equal(existsSync(page.path), false)
  assert.equal(existsSync(f.log), false)
  assert.equal(historyRecords(f.paths).filter(record => record.action === 'ARCHIVE_KNOWLEDGE').length, 1)
  assert.ok(knownLogPaths(f.config, f.paths).includes(f.log), 'archived sources remain discoverable from ingest history')
  await processLog({}, f.config, f.paths, governance, null, f.log)
  assert.equal(historyRecords(f.paths).length, 1)
})

test('simultaneously missing logs in one project pause all automatic archiving', async () => {
  const f = fixture()
  const first = addPage(f)
  const secondLog = join(f.paths.PROJECTS, '示例项目', '日志', '2026-10-06.md')
  const secondSource = '00Projects/示例项目/日志/2026-10-06.md'
  writeFileSync(secondLog, '另一日的观察。')
  const secondPage = join(f.paths.KNOWLEDGE, '另一流程.md')
  writeFileSync(secondPage, knowledge([secondSource]))
  unlinkSync(f.log)
  unlinkSync(secondLog)
  assert.ok(knownLogPaths(f.config, f.paths).includes(secondLog))
  assert.equal((await processLog({}, f.config, f.paths, governance, null, f.log)).status, 'waiting_source_removal')
  const waiting = JSON.parse(readText(f.statePath))
  waiting.source_missing_since = new Date(Date.now() - 10_000).toISOString()
  writeJsonAtomic(f.statePath, waiting)

  const result = await processLog({}, f.config, f.paths, governance, null, f.log)
  assert.equal(result.status, 'waiting_bulk_removal')
  assert.equal(readText(first.path), first.text)
  assert.equal(existsSync(secondPage), true)
  assert.equal(historyRecords(f.paths).length, 0)
})

test('missing project overview pauses archiving when the log also disappears', async () => {
  const f = fixture()
  const page = addPage(f)
  unlinkSync(f.log)
  unlinkSync(f.context.projectOverviewPath)
  assert.equal((await processLog({}, f.config, f.paths, governance, null, f.log)).status, 'waiting_source_removal')
  const waiting = JSON.parse(readText(f.statePath))
  waiting.source_missing_since = new Date(Date.now() - 10_000).toISOString()
  writeJsonAtomic(f.statePath, waiting)

  const result = await processLog({}, f.config, f.paths, governance, null, f.log)
  assert.equal(result.status, 'waiting_environment')
  assert.equal(readText(page.path), page.text)
  assert.equal(historyRecords(f.paths).length, 0)
})

test('two citation spellings of the same empty source still count as a sole source', async () => {
  const f = fixture('')
  const alias = f.context.logRelative.replace(/\.md$/u, '') + '|10 月 7 日日志'
  const page = addPage(f, [f.context.logRelative, alias])
  await passEmptyGrace(f)

  await processLog({}, f.config, f.paths, governance, null, f.log)
  assert.equal(existsSync(page.path), false)
  assert.equal(historyRecords(f.paths)[0].action, 'ARCHIVE_KNOWLEDGE')
})

test('a missing second source prevents automatic removal of a multi-source page', async () => {
  const f = fixture('')
  const other = '00Projects/示例项目/日志/2026-10-06.md'
  const page = addPage(f, [f.context.logRelative, other])
  await passEmptyGrace(f)

  await processLog({}, f.config, f.paths, governance, null, f.log)
  assert.equal(readText(page.path), page.text)
  assert.equal(historyRecords(f.paths).length, 0)
  const state = JSON.parse(readText(f.statePath))
  assert.deepEqual(state.source_audit_results.map(item => item.status), ['manual_review'])
  assert.ok(readdirSync(f.paths.CONFLICTS).some(name => name.endsWith('.json')))
})

for (const humanInput of ['JSON decision', 'Markdown decision note']) {
  test(`an existing ${humanInput} prevents automatic archiving and stays awaiting review`, async () => {
    const f = fixture('')
    const page = addPage(f)
    await passEmptyGrace(f)
    const now = new Date().toISOString()
    const record = {
      schema_version: '2.0', review_id: randomUUID(), target: page.relative,
      status: 'pending', decision: humanInput === 'JSON decision' ? 'keep_current' : '',
      decision_note: humanInput === 'JSON decision' ? '人工确认暂时保留原页，继续核查。' : '',
      created_at: now, last_seen_at: now, project: f.context.projectName,
      source_log: f.context.logRelative, source_logs: [f.context.logRelative],
      evidence: [], candidate: { topic: '审批流程', statement: '来源日志已清空，待人工核查。' },
      relation: { relation: 'content_refinement', primary_target: page.relative },
      plan: { action: 'MANUAL_REVIEW', target: page.relative },
      validation: { verdict: 'manual_review', risk_flags: ['source_log_empty'] },
      reason: '来源日志已清空，需要人工核查。', current_target_content: page.text,
    }
    const entry = saveReview(f.paths, newReviewEntry(f.paths, record), record)
    if (humanInput === 'Markdown decision note') {
      const markdown = readText(entry.mdPath)
      assert.match(markdown, /^decision_note: ""$/mu)
      writeFileSync(entry.mdPath, markdown.replace(/^decision_note: ""$/mu, 'decision_note: "人工正在核查，请勿自动归档。"'))
    }

    await processLog({}, f.config, f.paths, governance, null, f.log)
    assert.equal(readText(page.path), page.text)
    assert.equal(historyRecords(f.paths).length, 0)
    assert.equal(JSON.parse(readText(f.statePath)).status, 'awaiting_review')
    assert.equal(JSON.parse(readText(entry.jsonPath)).status, 'pending')
    if (humanInput === 'JSON decision') assert.equal(JSON.parse(readText(entry.jsonPath)).decision, 'keep_current')
    else assert.match(readText(entry.mdPath), /decision_note: "人工正在核查，请勿自动归档。"/u)
  })
}

test('an interrupted archive transaction recovers a committed archive without rewriting it', () => {
  const f = fixture('')
  const page = addPage(f)
  const tx = beginTransaction(f.paths, {
    action: 'ARCHIVE_KNOWLEDGE', targetRelative: page.relative, targetAbsolute: page.path,
    sourceLog: f.context.logRelative, project: f.context.projectName,
  })
  const archivedPath = archiveTransaction(f.paths, tx)
  const archive = resolve(f.config.vaultPath, ...archivedPath.split('/'))
  assert.equal(existsSync(page.path), false)
  assert.equal(readText(archive), page.text)

  const recovered = recoverTransactions(f.config, f.paths)
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].status, 'committed')
  assert.equal(recovered[0].action, 'ARCHIVE_KNOWLEDGE')
  assert.equal(recovered[0].archived_path, archivedPath)
  assert.equal(readText(archive), page.text)
  assert.deepEqual(recoverTransactions(f.config, f.paths), [])
})

test('recovery retains a live page if interruption preceded archive removal', () => {
  const f = fixture('')
  const page = addPage(f)
  const tx = beginTransaction(f.paths, {
    action: 'ARCHIVE_KNOWLEDGE', targetRelative: page.relative, targetAbsolute: page.path,
    sourceLog: f.context.logRelative, project: f.context.projectName,
  })
  tx.archived_path = '.dsh/runtime/knowledge-archive/recovery-copy.md'
  writeTextAtomic(resolve(f.config.vaultPath, ...tx.archived_path.split('/')), page.text, true)
  writeJsonAtomic(join(f.paths.HISTORY, 'pending', tx.id + '.json'), {
    ...tx, status: 'prepared', after_hash: null, after_content: null,
  })

  const recovered = recoverTransactions(f.config, f.paths)
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].status, 'rolled_back')
  assert.equal(readText(page.path), page.text)
})
