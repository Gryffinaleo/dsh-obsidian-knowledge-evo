import { existsSync } from 'node:fs'
import { candidateEvidence, candidateSourceLogs, hashText, readText, resolveKnowledgeTarget, validateKnowledgeDocument, verifySourceSnapshot, hasSourceReference } from './utils.js'
import { beginTransaction, commitHistory, rollbackTransaction, writeTransaction, archiveTransaction, rollbackArchiveTransaction } from './version-history.js'
import { recordManualReview } from './conflict-handler.js'
import { validateSourceReferences } from './source-reference.js'

export function archiveUnsupportedKnowledge({config,paths,snapshot,page}) {
  const source=verifySourceSnapshot(snapshot)
  if(!source.ok)throw new Error('归档前原始资料发生变化: '+source.reason)
  if(snapshot.logText.trim())throw new Error('归档只允许已清空或已删除的来源日志')
  const targetAbsolute=resolveKnowledgeTarget(config,paths,page.relative)
  if(!existsSync(targetAbsolute)||hashText(readText(targetAbsolute))!==page.hash)throw new Error('归档目标在来源核对后发生变化')
  const candidate={topic:page.title,statement:'唯一来源已经失效，将原知识页从活跃库撤回并保存可恢复副本。',confidence:1,evidence:[]}
  const relation={relation:'content_refinement',primary_target:page.relative,planned_action:'ARCHIVE_KNOWLEDGE',source_revision:true,
    reason:'当前知识页唯一引用的日志已清空或删除，不再有可验证的正面来源。'}
  const plan={action:'ARCHIVE_KNOWLEDGE',target:page.relative,current_content_hash:page.hash,
    change_summary:'唯一原始来源失效，将知识页可恢复归档'}
  const validation={verdict:'pass',reason:'目标页仅引用已失效的日志；归档保留完整原文与事务历史，不保留失据的活跃知识。',
    risk_flags:[],source_log_absent:!!snapshot.sourceLogAbsent}
  const tx=beginTransaction(paths,{action:'ARCHIVE_KNOWLEDGE',targetRelative:page.relative,targetAbsolute,
    sourceLog:snapshot.context.logRelative,project:snapshot.context.projectName,candidate,relation,plan,validation})
  try{
    if(tx.before_hash!==page.hash)throw new Error('归档目标版本已变化')
    const archivedPath=archiveTransaction(paths,tx)
    const sourceAfterArchive=verifySourceSnapshot(snapshot)
    if(!sourceAfterArchive.ok)throw new Error('归档期间原始资料发生变化: '+sourceAfterArchive.reason)
    if(existsSync(targetAbsolute))throw new Error('归档后活跃知识仍存在')
    commitHistory(paths,tx,{status:'committed',afterContent:null,verification:{ok:true,archived_path:archivedPath,archive_hash:tx.before_hash}})
    return {status:'committed',action:'ARCHIVE_KNOWLEDGE',target:page.relative,history_id:tx.id,archived_path:archivedPath}
  }catch(error){
    const rolledBack=rollbackArchiveTransaction(paths,tx)
    commitHistory(paths,tx,{status:rolledBack?'rolled_back':'rollback_conflict',afterContent:existsSync(targetAbsolute)?readText(targetAbsolute):null,
      verification:{ok:false,archived_path:tx.archived_path||null},error})
    throw error
  }
}

function evidenceLines(snapshot, candidate) {
  return candidateEvidence(candidate, snapshot).map(item => {
    const dateLabel = item.source_log.split('/').pop()?.replace(/\.md$/i, '') || '日志'
    const label = `${snapshot.context.projectName} / ${dateLabel}`
    return {
      source_log: item.source_log,
      line: `- [[${item.source_log}|${label}]] — ${item.excerpt}`,
    }
  })
}

function appendEvidence(current, entries) {
  const missing = entries.filter(item => !hasSourceReference(current,item.source_log))
  if (!missing.length) return { changed: false, content: current }
  const lines = missing.map(item => item.line).join('\n')
  const heading = '## 来源与证据'
  const idx = current.indexOf(heading)
  if (idx < 0) {
    return { changed: true, content: `${current.trimEnd()}\n\n${heading}\n\n${lines}\n` }
  }
  const bodyStart = idx + heading.length
  const rest = current.slice(bodyStart)
  const next = rest.search(/\n##\s+/u)
  if (next < 0) {
    return { changed: true, content: `${current.trimEnd()}\n${lines}\n` }
  }
  const insertAt = bodyStart + next
  return {
    changed: true,
    content: `${current.slice(0, insertAt).trimEnd()}\n${lines}\n\n${current.slice(insertAt).replace(/^\s+/, '')}`,
  }
}

function verifyTarget(action, targetAbsolute, expectedContent, sourceLogRelative) {
  if (!existsSync(targetAbsolute)) return { ok: false, reason: 'target_missing_after_write' }
  const current = readText(targetAbsolute)
  if (hashText(current) !== hashText(expectedContent)) return { ok: false, reason: 'written_content_hash_mismatch' }
  const doc = validateKnowledgeDocument(current, sourceLogRelative)
  if (!doc.ok) return { ok: false, reason: doc.reason }
  return { ok: true, hash: hashText(current) }
}

export async function executeEligibleAction({ config, paths, snapshot, candidate, relation, plan, validation, ctx, workspace, onManualReview }) {
  const manualReview=details=>onManualReview ? onManualReview(details) : recordManualReview(config,paths,details,{ctx,workspace})
  const source = verifySourceSnapshot(snapshot)
  if (!source.ok) throw new Error(`执行前原始资料发生变化: ${source.reason}`)

  if (plan.action === 'NO_OP') return { status: 'noop', action: 'NO_OP' }

  if (plan.action === 'MANUAL_REVIEW' || validation?.verdict === 'manual_review' || validation?.verdict === 'reject') {
    return manualReview({
      snapshot, candidate, relation, plan, validation,
      reason: validation?.reason || relation?.reason || '需要人工治理',
    })
  }

  if (['REWRITE_KNOWLEDGE','CREATE_KNOWLEDGE'].includes(plan.action) && validation?.verdict !== 'pass') {
    return manualReview({snapshot,candidate,relation,plan,validation,reason:'语义写入必须取得明确的独立校验 pass'})
  }
  if (['REWRITE_KNOWLEDGE','CREATE_KNOWLEDGE'].includes(plan.action) && validation?.risk_flags?.length) {
    return manualReview({snapshot,candidate,relation,plan,validation,reason:'独立校验仍有未解决风险，禁止带风险放行语义写入'})
  }

  const targetRelative = plan.target
  let targetAbsolute
  try{targetAbsolute=resolveKnowledgeTarget(config,paths,targetRelative)}catch(error){
    return manualReview({snapshot,candidate,relation,plan,validation,reason:String(error)})
  }
  const checkSources=(content,currentContent='')=>validateSourceReferences({config,paths,snapshot,candidate,action:plan.action,content,currentContent})

  if (plan.action === 'APPEND_EVIDENCE') {
    if (!existsSync(targetAbsolute)) {
      return manualReview({
        snapshot, candidate, relation, plan, validation,
        reason: '证据补充目标知识不存在',
      })
    }
    const current = readText(targetAbsolute)
    if(!plan.current_content_hash || hashText(current)!==plan.current_content_hash){
      return manualReview({snapshot,candidate,relation,plan,validation,reason:'证据补充目标在关系判断后发生变化，需要重新判断'})
    }
    const appended = appendEvidence(current, evidenceLines(snapshot, candidate))
    const refs=checkSources(appended.content,current)
    if(!refs.ok)return manualReview({snapshot,candidate,relation,plan,validation,reason:refs.reason})
    if (!appended.changed) return { status: 'noop', action: 'APPEND_EVIDENCE', reason: 'evidence_already_present' }
    const doc=validateKnowledgeDocument(appended.content,candidateSourceLogs(candidate,snapshot))
    if(!doc.ok)return manualReview({snapshot,candidate,relation,plan,validation,reason:'证据补充文档不合法: '+doc.reason})

    const tx = beginTransaction(paths, {
      action: 'APPEND_EVIDENCE', targetRelative, targetAbsolute,
      sourceLog: snapshot.context.logRelative, project: snapshot.context.projectName,
      candidate, relation, plan, validation,
    })
    try {
      if(tx.before_hash!==hashText(current))throw new Error('证据补充目标已变化')
      writeTransaction(paths,tx,appended.content)
      const verified = verifyTarget('APPEND_EVIDENCE', targetAbsolute, appended.content, candidateSourceLogs(candidate,snapshot))
      if (!verified.ok) throw new Error(`写后验证失败: ${verified.reason}`)
      commitHistory(paths, tx, { status: 'committed', afterContent: appended.content, verification: verified })
      return { status: 'committed', history_id:tx.id, action: 'APPEND_EVIDENCE', target: targetRelative, verification: verified }
    } catch (error) {
      const rolledBack=rollbackTransaction(tx,appended.content)
      commitHistory(paths, tx, { status: rolledBack?'rolled_back':'rollback_conflict', afterContent: existsSync(targetAbsolute)?readText(targetAbsolute):null, verification: { ok: false }, error })
      throw error
    }
  }

  if (plan.action === 'REWRITE_KNOWLEDGE') {
    if (!existsSync(targetAbsolute)) {
      return manualReview({ snapshot, candidate, relation, plan, validation, reason: '重构目标知识不存在' })
    }
    const current = readText(targetAbsolute)
    if (!plan.current_content_hash || hashText(current) !== plan.current_content_hash) {
      return manualReview({ snapshot, candidate, relation, plan, validation, reason: '目标知识在计划生成后发生变化，拒绝覆盖' })
    }
    const doc = validateKnowledgeDocument(plan.proposed_content, candidateSourceLogs(candidate,snapshot))
    if (!doc.ok) {
      return manualReview({ snapshot, candidate, relation, plan, validation, reason: `拟议知识文档不合法: ${doc.reason}` })
    }
    const refs=checkSources(plan.proposed_content,current)
    if(!refs.ok)return manualReview({snapshot,candidate,relation,plan,validation,reason:refs.reason})

    const tx = beginTransaction(paths, {
      action: 'REWRITE_KNOWLEDGE', targetRelative, targetAbsolute,
      sourceLog: snapshot.context.logRelative, project: snapshot.context.projectName,
      candidate, relation, plan, validation,
    })
    try {
      if(tx.before_hash!==plan.current_content_hash)throw new Error('重构目标已变化')
      writeTransaction(paths,tx,plan.proposed_content)
      const verified = verifyTarget('REWRITE_KNOWLEDGE', targetAbsolute, plan.proposed_content, candidateSourceLogs(candidate,snapshot))
      if (!verified.ok) throw new Error(`写后验证失败: ${verified.reason}`)
      commitHistory(paths, tx, { status: 'committed', afterContent: plan.proposed_content, verification: verified })
      return { status: 'committed', history_id:tx.id, action: 'REWRITE_KNOWLEDGE', target: targetRelative, verification: verified }
    } catch (error) {
      const rolledBack=rollbackTransaction(tx,plan.proposed_content)
      const restored = existsSync(targetAbsolute) ? readText(targetAbsolute) : null
      commitHistory(paths, tx, { status: rolledBack?'rolled_back':'rollback_conflict', afterContent: restored, verification: { ok: false }, error })
      throw error
    }
  }

  if (plan.action === 'CREATE_KNOWLEDGE') {
    if (existsSync(targetAbsolute)) {
      return manualReview({ snapshot, candidate, relation, plan, validation, reason: '新知识目标文件已经存在' })
    }
    const doc = validateKnowledgeDocument(plan.proposed_content, candidateSourceLogs(candidate,snapshot))
    if (!doc.ok) {
      return manualReview({ snapshot, candidate, relation, plan, validation, reason: `拟议知识文档不合法: ${doc.reason}` })
    }
    const refs=checkSources(plan.proposed_content)
    if(!refs.ok)return manualReview({snapshot,candidate,relation,plan,validation,reason:refs.reason})

    const tx = beginTransaction(paths, {
      action: 'CREATE_KNOWLEDGE', targetRelative, targetAbsolute,
      sourceLog: snapshot.context.logRelative, project: snapshot.context.projectName,
      candidate, relation, plan, validation,
    })
    try {
      if(tx.before_exists)throw new Error('新建目标已存在')
      writeTransaction(paths,tx,plan.proposed_content)
      const verified = verifyTarget('CREATE_KNOWLEDGE', targetAbsolute, plan.proposed_content, candidateSourceLogs(candidate,snapshot))
      if (!verified.ok) throw new Error(`写后验证失败: ${verified.reason}`)
      commitHistory(paths, tx, { status: 'committed', afterContent: plan.proposed_content, verification: verified })
      return { status: 'committed', history_id:tx.id, action: 'CREATE_KNOWLEDGE', target: targetRelative, verification: verified }
    } catch (error) {
      const rolledBack=rollbackTransaction(tx,plan.proposed_content)
      commitHistory(paths, tx, { status: rolledBack?'rolled_back':'rollback_conflict', afterContent: existsSync(targetAbsolute)?readText(targetAbsolute):null, verification: { ok: false }, error })
      throw error
    }
  }

  return manualReview({ snapshot, candidate, relation, plan, validation, reason: `未知或不允许自动执行的动作: ${plan.action}` })
}
