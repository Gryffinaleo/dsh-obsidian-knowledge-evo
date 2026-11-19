import { existsSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { hashText, readText, writeJsonAtomic, writeTextAtomic, removeIfExists, pathWithin } from './utils.js'

// Narrow, deterministic YAML frontmatter reader: scalar fields and | / > notes.
// No YAML tags, aliases, collections or duplicate keys are accepted.
export function parseGovernanceMarkdown(text){
  const match=text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u)
  if(!match)throw new Error('治理 Markdown 缺少 Frontmatter')
  const fields={}
  const lines=match[1].split(/\r?\n/)
  for(let i=0;i<lines.length;i++){
    const line=lines[i]
    if(!line.trim()||line.trimStart().startsWith('#'))continue
    const m=line.match(/^([a-z_]+):\s*(.*)$/u)
    if(!m)throw new Error('无法解析治理 Frontmatter: '+line)
    const [,key,raw]=m
    if(Object.hasOwn(fields,key))throw new Error('重复 Frontmatter 字段: '+key)
    let value=raw.trim()
    if(/^[|>][-+]?$/u.test(value)){
      const block=[]
      while(i+1<lines.length && (/^\s/u.test(lines[i+1])||!lines[i+1].trim()))block.push(lines[++i].replace(/^ {1,2}/u,''))
      value=block.join(value.startsWith('>')?' ':'\n').trim()
    }else if(value.startsWith('"')){
      try{value=JSON.parse(value)}catch{throw new Error(key+' 的双引号字符串不合法')}
    }else if(value.startsWith("'")){
      if(!value.endsWith("'"))throw new Error(key+' 的单引号字符串不完整')
      value=value.slice(1,-1).replace(/''/g,"'")
    }else{
      value=value.replace(/\s+#.*$/u,'').trim()
      if(/^[\[\{!&*]/u.test(value))throw new Error(key+' 必须是标量字符串')
      if(value==='null'||value==='~')value=''
    }
    if(typeof value!=='string')throw new Error(key+' 必须是字符串')
    fields[key]=value
  }
  return fields
}

export function decisionInput(text){
  const fields=parseGovernanceMarkdown(text)
  return {review_id:fields.review_id||'',status:fields.status||'pending',decision:(fields.decision||'').trim(),decision_note:(fields.decision_note||'').trim()}
}
export function decisionId(input){return hashText(JSON.stringify([input.review_id,input.decision,input.decision_note]))}
export function targetOf(record){
  if(record.relation?.relation==='new_knowledge'||record.plan?.action==='CREATE_KNOWLEDGE')return null
  if(Object.hasOwn(record,'target'))return record.target
  return record.relation?.primary_target??record.plan?.target??null
}

export function renderGovernance(record){
  const frontmatter={
    type:'knowledge_governance',status:record.status,review_id:record.review_id,
    decision:record.decision||'',decision_note:record.decision_note||'',
    decided_at:record.decided_at||'',resolved_at:record.resolved_at||'',
    resolution:record.resolution||'',final_action:record.final_action||'',history_id:record.history_id||'',
    approved_plan_hash:record.approved_plan?.plan_hash||'',
    last_error:record.last_error||'',reopened_from:record.reopened_from||'',
    created_at:record.created_at,last_seen_at:record.last_seen_at,
    occurrence_count:record.occurrence_count,target:targetOf(record)||'',
  }
  return ['---',...Object.entries(frontmatter).map(([key,value])=>key+': '+JSON.stringify(value??'')),'---','',
    '# 人工治理：'+(record.candidate?.topic||'知识变更'),'',
    '编辑 Frontmatter 的 decision 和 decision_note 后保存。approve_candidate 确认候选方向；keep_current 保留当前知识（请填写理由）；custom 按自然语言说明处理（必填 decision_note）；defer 暂缓。approve_exact 仅由 Harness 卡片生成并绑定完整方案，不可手填。其余字段由系统维护。','',
    'Harness 交互卡片会展示最终目标与完整拟写入正文；卡片批准时，系统在 JSON 中绑定该正文、来源、知识库版本和治理规则。approved_plan_hash 是只读审计字段。','',
    ...(record.proposal_instruction?['## 最近一次人工修改要求',record.proposal_instruction,'']:[]),
    'occurrence_count 是 observation 接收次数（包含重复投递），仅用于展示和历史累计，不代表独立来源或项目数量，不参与自动执行判断。','',
    '## 治理问题',record.reason||'','',
    '## 最新候选',record.candidate?.statement||'','',
    '## 累计来源与证据',...(record.evidence||[]).map(e=>'- '+e.source_log+'\n> '+e.excerpt),'',
    '## 当前目标知识',record.current_target_content||'无现有目标知识。','',
    '## 观察历史',...(record.observations||[]).map((o,i)=>String(i+1)+'. '+o.observed_at+' | '+(o.candidate?.statement||'')+' | '+(o.source_logs||[]).join('、')),'',
    '完整 observation history、Plan、Validation、人工决定与执行结果保存在同名 JSON 中。','',
  ].join('\n')
}

function entryFor(paths,file,record){
  if(basename(file)!==file||!file.endsWith('.json')||file.startsWith('.'))throw new Error('非法治理记录文件名')
  const jsonPath=join(paths.CONFLICTS,file),mdPath=jsonPath.replace(/\.json$/u,'.md')
  if(!pathWithin(paths.CONFLICTS,jsonPath)||!pathWithin(paths.CONFLICTS,mdPath))throw new Error('治理文件越界')
  return {file,jsonPath,mdPath,record}
}

// The journal makes interrupted JSON + Markdown updates replayable. Callers must
// hold the shared governance lock for reads, recovery and writes.
export function recoverGovernancePairs(paths){
  if(!existsSync(paths.CONFLICTS))return
  for(const file of readdirSync(paths.CONFLICTS).filter(v=>/^\.governance-tx-.*\.json$/u.test(v))){
    const journalPath=join(paths.CONFLICTS,file)
    const tx=JSON.parse(readText(journalPath))
    const entry=entryFor(paths,tx.file,tx.record)
    const current=existsSync(entry.mdPath)?readText(entry.mdPath):null
    // Preserve a decision edited after the interrupted update, then resync state.
    if(current && hashText(current)!==tx.old_md_hash && current!==tx.markdown){
      const input=decisionInput(current)
      if(input.review_id!==tx.record.review_id)throw new Error('治理恢复时 review_id 不一致')
      if(tx.record.status!=='resolved'){
        tx.record.decision=input.decision;tx.record.decision_note=input.decision_note
      }
      tx.markdown=renderGovernance(tx.record)
    }
    writeJsonAtomic(entry.jsonPath,tx.record)
    writeTextAtomic(entry.mdPath,tx.markdown)
    removeIfExists(journalPath)
  }
}

export function readReviews(paths){
  recoverGovernancePairs(paths)
  if(!existsSync(paths.CONFLICTS))return []
  const entries=[]
  for(const file of readdirSync(paths.CONFLICTS).filter(v=>!v.startsWith('.')&&v.endsWith('.json'))){
    const entry=entryFor(paths,file,null)
    const record=JSON.parse(readText(entry.jsonPath))
    if(!record||typeof record!=='object'||Array.isArray(record)||typeof record.review_id!=='string'||!record.review_id.trim()){
      throw new Error('治理记录结构损坏，请检查: '+entry.jsonPath)
    }
    entries.push({...entry,record})
  }
  return entries
}

export function newReviewEntry(paths,record){return entryFor(paths,'review__'+record.review_id+'.json',record)}

export function saveReview(paths,entry,record,{preserveInput=true,expectedDecision=null,allowMalformed=false}={}){
  const old=existsSync(entry.mdPath)?readText(entry.mdPath):null
  let malformed=false
  if(old){
    let input
    try{
      input=decisionInput(old)
      if(input.review_id!==record.review_id)throw new Error('治理 Markdown review_id 与 JSON 不一致')
    }catch(error){if(!allowMalformed)throw error;malformed=true;input=null}
    if(input){
    if(expectedDecision && decisionId(input)!==expectedDecision)throw new Error('人工决定在执行期间已改变，请重新处理')
    if(preserveInput&&record.status!=='resolved'){
      record={...record,decision:input.decision,decision_note:input.decision_note}
    }
    }
  }
  const markdown=malformed?old:renderGovernance(record)
  const journalPath=join(paths.CONFLICTS,'.governance-tx-'+randomUUID()+'.json')
  writeJsonAtomic(journalPath,{file:entry.file,record,markdown,old_md_hash:old===null?null:hashText(old)})
  writeJsonAtomic(entry.jsonPath,record)
  writeTextAtomic(entry.mdPath,markdown)
  removeIfExists(journalPath)
  return {...entry,record}
}
