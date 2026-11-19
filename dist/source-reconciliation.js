import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { scanKnowledgeCorpus } from './retrieval.js'
import { hashText, verifySourceSnapshot, readText, nowIso, pathWithin, validKnowledgePath } from './utils.js'
import { withEvolutionQueue } from './evolution.js'
import { validatePlan } from './validator.js'
import { generatePlan } from './knowledge-plan.js'
import { executeEligibleAction, archiveUnsupportedKnowledge } from './knowledge-update.js'
import { recordManualReview } from './conflict-handler.js'
import { canonicalSource, extractSourceReferences, resolveProjectSource } from './source-reference.js'
import { withGovernanceLock } from './governance-lock.js'
import { decisionId, decisionInput, readReviews, saveReview, targetOf } from './governance-store.js'
import { knowledgeClaimUnits } from './claim-audit.js'

function citesSource(text,sourceLog){
  const expected=canonicalSource(sourceLog)
  for(const ref of extractSourceReferences(text)){
    try{if(canonicalSource(ref)===expected)return true}catch{}
  }
  return false
}

export function referencedPages(corpus, sourceLog){
  return corpus.pages.filter(page=>citesSource(page.text,sourceLog))
}

export function sourceAuditFingerprint(snapshot,corpus){
  const pages=referencedPages(corpus,snapshot.context.logRelative)
  // Revision 2 retries old completed states that only created an unusable
  // empty-source manual review instead of retracting unsupported knowledge.
  return hashText(JSON.stringify(['source-audit-v2',snapshot.logHash,pages.map(page=>[page.relative,page.hash]).sort((a,b)=>a[0].localeCompare(b[0]))]))
}

function committedArchives(paths,sourceLog){
  const found=new Map()
  if(!existsSync(paths.HISTORY))return found
  for(const day of readdirSync(paths.HISTORY,{withFileTypes:true})){
    if(!day.isDirectory()||!/^\d{4}-\d{2}-\d{2}$/u.test(day.name))continue
    const dir=join(paths.HISTORY,day.name)
    for(const file of readdirSync(dir).filter(name=>name.endsWith('.json'))){
      const tx=JSON.parse(readText(join(dir,file)))
      if(tx.status!=='committed'||tx.action!=='ARCHIVE_KNOWLEDGE'||tx.source_log!==sourceLog||!validKnowledgePath(tx.target))continue
      const target=resolve(paths.VAULT,...tx.target.split('/'))
      const archive=resolve(paths.VAULT,...String(tx.archived_path||'').split('/'))
      if(!pathWithin(paths.KNOWLEDGE,target)||existsSync(target)||!tx.archived_path||!pathWithin(paths.RUNTIME,archive)||!existsSync(archive))continue
      if(hashText(readText(archive))!==tx.before_hash)continue
      const previous=found.get(tx.target)
      if(!previous||String(previous.finished_at)<String(tx.finished_at))found.set(tx.target,tx)
    }
  }
  return found
}

// Finish a review even when the process stopped after committing the archive.
// A decision typed by a person in the Markdown or JSON always takes priority.
export async function reconcileArchivedSourceReviews(paths,snapshot){
  if(snapshot.logText.trim())return 0
  return withGovernanceLock(paths,async()=>{
    const entries=readReviews(paths).filter(entry=>{
      const record=entry.record,flags=record.validation?.risk_flags||[]
      return ['pending','failed_retriable'].includes(record.status)&&record.source_log===snapshot.context.logRelative&&
        (flags.includes('source_log_empty')||flags.includes('source_log_missing')||!snapshot.logText.trim())
    })
    if(!entries.length)return 0
    const archives=committedArchives(paths,snapshot.context.logRelative)
    let closed=0
    for(const entry of entries){
      const record=entry.record,target=targetOf(record),tx=archives.get(target)
      if(!tx||!existsSync(entry.mdPath)||
        (record.decision&&record.decision!=='defer')||record.decision_note||record.approved_plan)continue
      const input=decisionInput(readText(entry.mdPath))
      if(input.review_id!==record.review_id||
        (input.decision&&input.decision!=='defer')||input.decision_note||!['pending','failed_retriable'].includes(input.status))continue
      saveReview(paths,entry,{...record,status:'resolved',resolved_at:nowIso(),resolution:'来源失效后已通过可恢复归档撤回活跃知识',
        final_action:'ARCHIVE_KNOWLEDGE',history_id:tx.transaction_id,last_error:''},{preserveInput:false,expectedDecision:decisionId(input)})
      closed++
    }
    return closed
  })
}

async function archiveWithoutOverridingDecision(config,paths,snapshot,page){
  return withGovernanceLock(paths,async()=>{
    for(const entry of readReviews(paths)){
      const record=entry.record
      if(targetOf(record)!==page.relative||record.source_log!==snapshot.context.logRelative)continue
      if(record.current_target_content&&hashText(record.current_target_content)!==page.hash)continue
      const input=existsSync(entry.mdPath)?decisionInput(readText(entry.mdPath)):null
      if(input&&input.review_id!==record.review_id)throw new Error('来源撤回前治理记录标识不一致')
      // A defer pauses that proposal, not the new fact that its only source
      // has disappeared. An explicit keep/custom/approval still takes priority.
      if((record.decision&&record.decision!=='defer')||record.decision_note||record.approved_plan||
        (input?.decision&&input.decision!=='defer')||input?.decision_note){
        return {blocked:true,review_id:record.review_id}
      }
    }
    return {blocked:false,execution:archiveUnsupportedKnowledge({config,paths,snapshot,page})}
  })
}

function primeOtherSources(config,paths,snapshot,page){
  const current=canonicalSource(snapshot.context.logRelative)
  const other=extractSourceReferences(page.text).filter(ref=>canonicalSource(ref)!==current)
  for(const ref of other){
    const source=resolveProjectSource(config,paths,ref)
    if(!snapshot.extraSourceHashes?.some(item=>item.path===source.path)){
      snapshot.extraSourceHashes=[...(snapshot.extraSourceHashes||[]),{...source,hash:hashText(readText(source.path))}]
    }
  }
  return other
}

// A shorter or corrected log can invalidate an existing page even when every
// newly extracted candidate is a duplicate. Audit the pages citing that log.
export async function reconcileSourcePages(ctx,config,paths,governance,workspace,snapshot,isStopped=()=>false,skipTargets=[]){
  return withEvolutionQueue(config.vaultPath,async()=>{
    const check=()=>{
      if(isStopped())throw new Error('来源修订核对已停止')
      const source=verifySourceSnapshot(snapshot)
      if(!source.ok)throw new Error('来源修订核对期间原始资料已变化: '+source.reason)
    }
    check()
    const initial=scanKnowledgeCorpus(config,paths)
    const skip=new Set(skipTargets)
    const targets=referencedPages(initial,snapshot.context.logRelative).map(page=>page.relative).filter(target=>!skip.has(target))
    const results=[]
    for(const target of targets){
      check()
      const corpus=scanKnowledgeCorpus(config,paths)
      const page=corpus.pages.find(item=>item.relative===target)
      if(!page||!citesSource(page.text,snapshot.context.logRelative))continue
      const excerpt=snapshot.logText.trim().split(/\r?\n/u).find(line=>line.trim())?.trim()||''
      if(!excerpt){
        const refs=extractSourceReferences(page.text)
        let uniqueSources
        try{uniqueSources=[...new Set(refs.map(canonicalSource))]}
        catch{uniqueSources=[]}
        if(uniqueSources.length===1&&uniqueSources[0]===canonicalSource(snapshot.context.logRelative)){
          const guarded=await archiveWithoutOverridingDecision(config,paths,snapshot,page)
          if(guarded.blocked){
            results.push({target,status:'manual_review',reason:'当前目标已有人工治理决定，暂停自动撤回',execution:{review_id:guarded.review_id}})
            continue
          }
          const execution=guarded.execution
          await reconcileArchivedSourceReviews(paths,snapshot)
          results.push({target,status:'committed',execution})
          continue
        }
        // Other cited logs may still support some claims. Give their complete
        // current text to the model and let independent validation check every
        // retained assertion. Missing/unsafe other sources require review.
        try{primeOtherSources(config,paths,snapshot,page)}catch(error){
          const reason='其他来源无法核验，不能自动撤回部分断言: '+String(error.message||error)
          const execution=await recordManualReview(config,paths,{snapshot,
            candidate:{topic:page.title,statement:'来源日志已失效，需要核对其他原始资料',confidence:1,evidence:[]},
            relation:{relation:'content_refinement',primary_target:target,planned_action:'MANUAL_REVIEW',reason,source_revision:true},
            plan:{action:'MANUAL_REVIEW',target,change_summary:reason},
            validation:{verdict:'manual_review',reason,risk_flags:['other_source_invalid']},reason,
          },{ctx,workspace})
          results.push({target,status:'manual_review',reason,execution})
          continue
        }
      }
      const candidate={
        topic:page.title,
        statement:'来源日志已被修订；只保留当前原始资料仍支持的知识内容。',
        confidence:1,
        evidence_excerpt:excerpt,
        evidence:[{source_log:snapshot.context.logRelative,excerpt}],
      }
      const relation={
        relation:'content_refinement',confidence:1,primary_target:target,
        target_excerpt:page.title,planned_action:'REWRITE_KNOWLEDGE',
        reason:'来源日志已修订，需逐条核对现有知识。若任何旧断言失去原始资料支持，重写原页以撤回该断言；不能将当前候选与旧页共有的部分判为重复而跳过。',
        source_revision:true,
      }
      const auditPlan={action:'REWRITE_KNOWLEDGE',target,current_content_hash:page.hash,
        proposed_content:page.text,change_summary:'核对现有知识是否仍受当前来源日志支持'}
      const audit=excerpt?await validatePlan(ctx,config,governance.validation,snapshot,candidate,relation,auditPlan,corpus.pages,workspace):
        {verdict:'reject',reason:'当前来源已清空或删除，旧页仍引用失效来源',risk_flags:['source_log_absent']}
      check()
      if(scanKnowledgeCorpus(config,paths).fingerprint!==corpus.fingerprint)throw new Error('来源核对期间知识库发生变化，需要重新核对')
      if(audit.verdict==='pass'){
        results.push({target,status:'supported',validation:audit})
        continue
      }
      const plan=await generatePlan(ctx,config,governance.plan,snapshot,candidate,relation,corpus.pages,workspace,null,{plan:auditPlan,validation:audit})
      check()
      if(!excerpt&&citesSource(plan.proposed_content,snapshot.context.logRelative)){
        const reason='修订方案仍引用已清空或删除的来源日志'
        const execution=await recordManualReview(config,paths,{snapshot,candidate,relation,plan,
          validation:{verdict:'manual_review',reason,risk_flags:['source_log_absent']},reason},{ctx,workspace})
        results.push({target,status:'manual_review',reason,execution})
        continue
      }
      if(!excerpt){
        let surviving=[]
        try{surviving=[...new Set(extractSourceReferences(plan.proposed_content).map(canonicalSource))]
          .filter(ref=>ref!==canonicalSource(snapshot.context.logRelative))}catch{}
        const core=plan.proposed_content.split(/\n##\s+来源与证据\s*\n/u)[0]
        if(!surviving.length||!knowledgeClaimUnits(core).length){
          const reason='修订方案没有保留可核验的其他来源及实质内容，不能写入空壳知识页'
          const execution=await recordManualReview(config,paths,{snapshot,candidate,relation,plan,
            validation:{verdict:'manual_review',reason,risk_flags:['no_surviving_evidence']},reason},{ctx,workspace})
          results.push({target,status:'manual_review',reason,execution})
          continue
        }
      }
      const validation=await validatePlan(ctx,config,governance.validation,snapshot,candidate,relation,plan,corpus.pages,workspace)
      check()
      if(scanKnowledgeCorpus(config,paths).fingerprint!==corpus.fingerprint)throw new Error('来源修订计划生成期间知识库发生变化，需要重新核对')
      const execution=await executeEligibleAction({config,paths,snapshot,candidate,relation,plan,validation,ctx,workspace})
      results.push({target,status:execution.status,execution,validation})
    }
    return results
  })
}
