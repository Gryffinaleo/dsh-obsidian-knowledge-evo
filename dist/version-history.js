import { basename, join, resolve } from 'node:path'
import { existsSync, readdirSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { hashText, nowIso, readText, sanitize, writeJsonAtomic, writeTextAtomic, removeIfExists, resolveKnowledgeTarget, validateKnowledgeDocument, candidateSourceLogs, pathWithin, rel } from './utils.js'

function recordName(transaction) {
  const time = transaction.started_at.slice(11, 19).replace(/:/g, '')
  const target = sanitize(basename(transaction.target_relative || 'knowledge', '.md'))
  return `${time}_${transaction.action}_${target}_${transaction.id.slice(0, 8)}.json`
}

export function beginTransaction(paths, { action, targetRelative, targetAbsolute, sourceLog, project, candidate, relation, plan, validation }) {
  const pendingDir=join(paths.HISTORY,'pending')
  if(existsSync(pendingDir))for(const file of readdirSync(pendingDir).filter(v=>v.endsWith('.json'))){
    const pending=JSON.parse(readText(join(pendingDir,file)))
    if(pending.target_absolute===targetAbsolute)throw new Error(`目标存在未完成事务，需要核对恢复: ${file}`)
  }
  const beforeExists = existsSync(targetAbsolute)
  const beforeContent = beforeExists ? readText(targetAbsolute) : null
  return {
    id: randomUUID(),
    started_at: nowIso(),
    action,
    target_relative: targetRelative,
    target_absolute: targetAbsolute,
    source_log: sourceLog,
    project,
    candidate,
    relation,
    plan_summary: plan?.change_summary ?? null,
    validation: validation ?? null,
    human_decision: plan?.human_decision ?? null,
    before_exists: beforeExists,
    before_hash: beforeContent === null ? null : hashText(beforeContent),
    before_content: beforeContent,
  }
}

export function writeTransaction(paths,transaction,content){
  const current=existsSync(transaction.target_absolute)?readText(transaction.target_absolute):null
  if(current!==transaction.before_content)throw new Error('写入前目标版本已变化')
  const journal=join(paths.HISTORY,'pending',transaction.id+'.json')
  writeJsonAtomic(journal,{...transaction,status:'prepared',after_hash:hashText(content),after_content:content})
  const latest=existsSync(transaction.target_absolute)?readText(transaction.target_absolute):null
  if(latest!==transaction.before_content)throw new Error('事务日志写入期间目标已变化')
  writeTextAtomic(transaction.target_absolute,content,!transaction.before_exists)
}

// Retire an unsupported page without losing its bytes. The prepared journal
// and archived copy are durable before the active file is removed.
export function archiveTransaction(paths, transaction) {
  if (transaction.action !== 'ARCHIVE_KNOWLEDGE' || !transaction.before_exists || typeof transaction.before_content !== 'string') throw new Error('归档事务缺少原有知识')
  if (!existsSync(transaction.target_absolute) || readText(transaction.target_absolute) !== transaction.before_content) throw new Error('归档前目标版本已变化')
  const archivedAbsolute = join(paths.RUNTIME, 'knowledge-archive', transaction.started_at.slice(0,10), `${transaction.id}_${sanitize(basename(transaction.target_relative,'.md'))}.md`)
  if (!pathWithin(paths.RUNTIME, archivedAbsolute)) throw new Error('归档路径越界')
  transaction.archived_path = rel(paths.VAULT, archivedAbsolute)
  const journal=join(paths.HISTORY,'pending',transaction.id+'.json')
  writeJsonAtomic(journal,{...transaction,status:'prepared',after_hash:null,after_content:null})
  writeTextAtomic(archivedAbsolute, transaction.before_content, true)
  if (!existsSync(transaction.target_absolute) || readText(transaction.target_absolute) !== transaction.before_content) throw new Error('归档副本写入期间目标已变化')
  unlinkSync(transaction.target_absolute)
  return transaction.archived_path
}

export function rollbackArchiveTransaction(paths, transaction) {
  const current=existsSync(transaction.target_absolute)?readText(transaction.target_absolute):null
  if(current===transaction.before_content)return true
  const archivedAbsolute=resolve(paths.VAULT,...String(transaction.archived_path||'').split('/'))
  if (!transaction.archived_path || !pathWithin(paths.RUNTIME,archivedAbsolute) || !existsSync(archivedAbsolute) || hashText(readText(archivedAbsolute))!==transaction.before_hash) return false
  if(current!==null && current!==transaction.before_content)return false
  if(current===null)writeTextAtomic(transaction.target_absolute,transaction.before_content,true)
  return true
}

export function rollbackTransaction(transaction, writtenContent) {
  const current=existsSync(transaction.target_absolute)?readText(transaction.target_absolute):null
  if(current===transaction.before_content)return true
  // Preserve a subsequent external edit instead of restoring an older snapshot over it.
  if(current===null || typeof writtenContent!=='string' || hashText(current)!==hashText(writtenContent))return false
  if (transaction.before_exists) {
    writeTextAtomic(transaction.target_absolute, transaction.before_content ?? '')
  } else {
    removeIfExists(transaction.target_absolute)
  }
  return true
}

export function commitHistory(paths, transaction, { status, afterContent = null, verification = null, error = null }) {
  const dir = join(paths.HISTORY, transaction.started_at.slice(0,10))
  const record = {
    schema_version: '2.0',
    transaction_id: transaction.id,
    started_at: transaction.started_at,
    finished_at: nowIso(),
    status,
    action: transaction.action,
    target: transaction.target_relative,
    project: transaction.project,
    source_log: transaction.source_log,
    candidate: transaction.candidate,
    relation: transaction.relation,
    change_summary: transaction.plan_summary,
    validation: transaction.validation ?? null,
    human_decision: transaction.human_decision ?? null,
    before_hash: transaction.before_hash,
    after_hash: afterContent === null ? null : hashText(afterContent),
    archived_path: transaction.archived_path ?? null,
    verification,
    error: error ? String(error?.stack || error) : null,
    before_content: transaction.before_content,
    after_content: afterContent,
  }
  writeJsonAtomic(join(dir, recordName(transaction)), record)
  // A failed cleanup must not roll back an already recorded commit.
  try{removeIfExists(join(paths.HISTORY,'pending',transaction.id+'.json'))}catch(error){console.warn('[knowledge-evolution] 事务日志清理失败',error)}
  return record
}

// Recovery never rewrites a knowledge file. Reconcile its actual state with the
// persisted before/after snapshots, retaining a conflict when they do not match.
export function recoverTransactions(config,paths){
  const pendingDir=join(paths.HISTORY,'pending')
  if(!existsSync(pendingDir))return []
  const recovered=[]
  for(const file of readdirSync(pendingDir).filter(v=>v.endsWith('.json'))){
    try{
      const tx=JSON.parse(readText(join(pendingDir,file)))
      if(!/^[0-9a-f-]{36}$/i.test(tx.id)||file!==tx.id+'.json'||!/^\d{4}-\d{2}-\d{2}T/.test(tx.started_at))throw new Error('事务标识不合法')
      const target=resolveKnowledgeTarget(config,paths,tx.target_relative)
      if(target!==tx.target_absolute)throw new Error('事务目标不一致')
      const current=existsSync(target)?readText(target):null
      let status='rollback_conflict'
      if(tx.action==='ARCHIVE_KNOWLEDGE'){
        const archive=resolve(config.vaultPath,...String(tx.archived_path||'').split('/'))
        if(!tx.archived_path||!pathWithin(paths.RUNTIME,archive))throw new Error('归档事务路径不合法')
        if(current===tx.before_content)status='rolled_back'
        else if(current===null&&existsSync(archive)&&hashText(readText(archive))===tx.before_hash)status='committed'
      }else if(current===tx.before_content)status='rolled_back'
      else if(typeof current==='string'&&hashText(current)===tx.after_hash&&validateKnowledgeDocument(current,candidateSourceLogs(tx.candidate)).ok)status='committed'
      const result=commitHistory(paths,tx,{status,afterContent:current,verification:{ok:status==='committed',recovered:true},error:status==='rollback_conflict'?'中断后目标与事务快照不一致，保留当前文件供人工核对':null})
      recovered.push(result)
    }catch(error){console.error('[knowledge-evolution] 事务恢复失败 | file='+file,error)}
  }
  return recovered
}
