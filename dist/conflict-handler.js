import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { candidateEvidence, hashText, nowIso, readText, pathWithin } from './utils.js'
import { withGovernanceLock } from './governance-lock.js'
import { matchGovernance } from './governance-match.js'
import { readReviews, newReviewEntry, saveReview, targetOf } from './governance-store.js'

function mergeEvidence(items){
  return [...new Map(items.map(e=>[JSON.stringify([e.source_log,e.excerpt]),e])).values()]
}
function observationKey(observation){
  // Observation content, not delivery time or regenerated Plan/Validation IDs.
  const evidence=observation.evidence||candidateEvidence(observation.candidate)
  return hashText(JSON.stringify([
    observation.candidate?.statement||'',observation.candidate?.topic||'',
    [...new Set(observation.source_logs||evidence.map(e=>e.source_log))].sort(),
    [...new Set(evidence.map(e=>JSON.stringify([e.source_log,e.excerpt])))].sort(),
  ]))
}
function currentTarget(config,paths,target){
  if(!target)return null
  const path=join(config.vaultPath,...target.split('/'))
  return pathWithin(paths.KNOWLEDGE,path)&&existsSync(path)?readText(path):null
}

export function recordManualReview(config,paths,data,{ctx,workspace}={}){
  return withGovernanceLock(paths,async()=>{
    const {snapshot,candidate,relation,plan,validation,reason}=data
    const target=relation?.relation==='new_knowledge'||plan?.action==='CREATE_KNOWLEDGE'
      ? null : relation?.primary_target??plan?.target??null
    const evidence=candidateEvidence(candidate,snapshot)
    const source_logs=[...new Set(evidence.map(e=>e.source_log))]
    const now=nowIso()
    const observation={observed_at:now,source_logs,evidence,candidate,relation,plan,validation,reason,project:snapshot.context.projectName}
    const sameTarget=readReviews(paths).filter(e=>targetOf(e.record)===target)
    const pending=sameTarget.filter(e=>['pending','failed_retriable','processing'].includes(e.record.status))
    const incoming={target,candidate,relation,reason,evidence}
    const matched=await matchGovernance(ctx,config,workspace,incoming,pending.map(e=>e.record))
    let entry=matched.match?pending.find(e=>e.record.review_id===matched.review_id):null
    let reopened_from=null
    if(!entry){
      const resolved=sameTarget.filter(e=>e.record.status==='resolved')
      const reopened=await matchGovernance(ctx,config,workspace,incoming,resolved.map(e=>e.record))
      if(reopened.match)reopened_from=reopened.review_id
    }
    const old=entry?.record
    const id=old?.review_id||randomUUID()
    const oldEvidence=old?.evidence||candidateEvidence(old?.candidate,{context:{logRelative:old?.source_log}})
    const oldSources=old?.source_logs||[...new Set([old?.source_log,...oldEvidence.map(e=>e.source_log)].filter(Boolean))]
    const observations=old?.observations|| (old?[{observed_at:old.created_at,source_logs:oldSources,evidence:oldEvidence,candidate:old.candidate,relation:old.relation,reason:old.reason}]:[])
    const mergedSources=[...new Set([...oldSources,...source_logs])]
    const mergedEvidence=mergeEvidence([...oldEvidence,...evidence])
    const newObservation=!observations.some(o=>observationKey(o)===observationKey(observation))
    const inputChanged=!!old&&(newObservation||mergedSources.length>oldSources.length||mergedEvidence.length>oldEvidence.length)
    const record={
      ...old,schema_version:'2.0',review_id:id,target,status:old?.status||'pending',
      decision:old?.decision||'',decision_note:old?.decision_note||'',decided_at:old?.decided_at||null,resolved_at:null,
      created_at:old?.created_at||now,last_seen_at:now,occurrence_count:(old?.occurrence_count||(old?1:0))+1,
      project:snapshot.context.projectName,source_log:snapshot.context.logRelative,
      source_logs:mergedSources,
      evidence:mergedEvidence,
      observations:newObservation?[...observations,observation]:observations,candidate,relation,plan,validation,reason,
      current_target_content:currentTarget(config,paths,target),reopened_from:old?.reopened_from||reopened_from,
      match_reason:matched.reason,
      ...(inputChanged?{
        status:'pending',attempt_count:0,next_retry_at:null,failed_input_hash:null,last_error:'',
        input_updated_at:now,
        failure_history:[...(old.failure_history||[]),...(old.last_error?[{last_error:old.last_error,attempt_count:old.attempt_count,last_attempt_id:old.last_attempt_id,superseded_at:now}]:[])],
      }:{}),
    }
    entry=saveReview(paths,entry||newReviewEntry(paths,record),record)
    return {status:'manual_review',review_id:id,record_json:entry.jsonPath,record_markdown:entry.mdPath}
  })
}
