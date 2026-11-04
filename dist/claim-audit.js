// The model judges semantic support; these units make it account for every
// substantive body line and let the host verify that cited quotes are real.
export function knowledgeClaimUnits(content){
  if(typeof content!=='string')return []
  const body=content.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*/u,'')
  const units=[]
  let inSources=false
  const structuralHeadings=new Set(['核心内容','适用场景','适用范围','判断与处理','边界与例外','流程','当前流程','当前做法','来源与证据'])
  for(const raw of body.split(/\r?\n/u)){
    const line=raw.trim()
    const heading=line.match(/^#{2,6}\s+(.+)$/u)
    if(heading){
      inSources=heading[1].trim()==='来源与证据'
      if(!inSources&&!structuralHeadings.has(heading[1].trim())&&heading[1].trim().length>=4)
        units.push({id:units.length+1,text:heading[1].trim()})
      continue
    }
    if(inSources){
      const description=line.replace(/^(?:[-*+]\s+|\d+[.)、]\s*)/u,'')
        .replace(/\[\[[^\]]+\]\]/gu,'')
        .replace(/\[[^\]]*\]\([^)]*\)/gu,'')
        .replace(/00Projects[\\/][^\s：；，、]+?\.md/gu,'')
        .replace(/^[\s:：—–-]+/u,'').trim()
      if(description.length>=4)units.push({id:units.length+1,text:description})
      continue
    }
    if(!line||/^#{1,6}\s/u.test(line)||/^\|?\s*[:-]+(?:\s*\|\s*[:-]+)+\s*\|?$/u.test(line))continue
    const statement=line.replace(/^(?:[-*+]\s+|\d+[.)、]\s*)/u,'').replace(/^>\s*/u,'').trim()
    if(statement.length<4)continue
    units.push({id:units.length+1,text:statement})
  }
  return units
}

function compact(value){return String(value||'').replace(/\s+/gu,'')}

export function checkClaimAudit(raw,units,sources,{allowUnresolved=false}={}){
  if(!Array.isArray(raw))return {ok:false,reason:'正式校验必须提供逐条 claim_checks 数组'}
  if(raw.length!==units.length)return {ok:false,reason:`claim_checks 必须覆盖全部 ${units.length} 条正文断言`}
  const sourceMap=new Map(sources.map(item=>[item.source_log,item.text]))
  const seen=new Set(),checks=[]
  for(const item of raw){
    if(!item||typeof item!=='object'||Array.isArray(item)||!Number.isInteger(item.claim_id)||
      item.claim_id<1||item.claim_id>units.length||seen.has(item.claim_id))return {ok:false,reason:'claim_checks 的 claim_id 必须逐条且不重复'}
    seen.add(item.claim_id)
    if(!(allowUnresolved?['supported','unsupported','uncertain']:['supported']).includes(item.status))return {ok:false,reason:`第 ${item.claim_id} 条断言状态不符合当前结论`}
    if(typeof item.reason!=='string'||item.reason.trim().length<6)return {ok:false,reason:`第 ${item.claim_id} 条须解释引句如何支持断言`}
    if(!Array.isArray(item.evidence)||!item.evidence.length)return {ok:false,reason:`第 ${item.claim_id} 条缺少原文引句`}
    const evidence=[]
    for(const ref of item.evidence){
      if(!ref||typeof ref.source_log!=='string'||typeof ref.quote!=='string'||compact(ref.quote).length<4||
        !sourceMap.has(ref.source_log)||!compact(sourceMap.get(ref.source_log)).includes(compact(ref.quote)))
        return {ok:false,reason:`第 ${item.claim_id} 条引句不在允许的原始资料中`}
      evidence.push({source_log:ref.source_log,quote:ref.quote.trim()})
    }
    checks.push({claim_id:item.claim_id,status:item.status,reason:item.reason.trim(),evidence})
  }
  return {ok:true,value:checks.sort((a,b)=>a.claim_id-b.claim_id)}
}
