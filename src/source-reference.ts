import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { candidateEvidence, hashText, hasSourceLink, pathWithin, readText } from './utils.js'

function decodePath(value){
  return value.replace(/(?:%[0-9a-f]{2})+/giu,part=>{try{return decodeURIComponent(part)}catch{return part}})
}
/** Read-only evidence roots a knowledge page may cite (never write targets). */
const EVIDENCE_ROOTS=['00Projects','02Literature']
const EVIDENCE_PREFIX=/^(?:00Projects|02Literature)[\/\\]/
const EVIDENCE_BARE=/00Projects[\/\\]|02Literature[\/\\]/u
function isProjectReference(value){return EVIDENCE_BARE.test(decodePath(value))}

export function canonicalSource(value){
  if(typeof value!=='string')throw new Error('来源必须是字符串')
  const decoded=decodePath(value.trim()).replace(/\\/g,'/')
  const relative=decoded.split('#')[0]
  if(!EVIDENCE_PREFIX.test(relative)||relative.split('/').some(p=>!p||p==='.'||p==='..')||/[<>:"|?*\x00-\x1f]/u.test(relative))throw new Error('来源路径不安全: '+value)
  return /\.md$/iu.test(relative)?relative:relative+'.md'
}

export function extractSourceReferences(content){
  const refs=[]
  // Consume structured references before scanning bare paths; otherwise a
  // spaced/encoded Markdown target could be misread as two different sources.
  let rest=String(content||'').replace(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/gu,(whole,target)=>{
    if(isProjectReference(target)){refs.push(target);return ' '}
    return whole
  })
  rest=rest.replace(/\]\(\s*(?:<([^>\n]+)>|([^\n]*?))(?:\s+"[^"\n]*")?\s*\)/gu,(whole,angle,plain)=>{
    const target=angle||plain
    if(isProjectReference(target)){refs.push(target);return ' '}
    return whole
  })
  for(const match of decodePath(rest).matchAll(/00Projects[\/\\][^\n\[\]<>`"|]+?\.md/giu))refs.push(match[0])
  return [...new Set(refs)]
}

export function resolveProjectSource(config,paths,value){
  const relative=canonicalSource(value),path=resolve(config.vaultPath,...relative.split('/'))
  const inProjects=pathWithin(paths.PROJECTS,path)
  const inLiterature=paths.LITERATURE?pathWithin(paths.LITERATURE,path):false
  if(!inProjects&&!inLiterature)throw new Error('来源路径越界: '+value)
  if(!existsSync(path)||!statSync(path).isFile())throw new Error('来源不存在或不是文件: '+relative)
  return {relative,path}
}

export function validateSourceReferences({config,paths,action,content,currentContent='',candidate,snapshot}){
  try{
    if(!['CREATE_KNOWLEDGE','REWRITE_KNOWLEDGE','APPEND_EVIDENCE'].includes(action))throw new Error('来源校验不支持该动作: '+action)
    const evidence=candidateEvidence(candidate,snapshot)
    if(candidate?.source_logs!==undefined&&(!Array.isArray(candidate.source_logs)||candidate.source_logs.some(v=>typeof v!=='string')))throw new Error('candidate.source_logs 必须是字符串数组')
    const candidateLogs=[...new Set([...evidence.map(e=>e.source_log),...(candidate?.source_logs||[])])]
    const allowed=new Set(candidateLogs.map(canonicalSource))
    if(action!=='CREATE_KNOWLEDGE'){
      for(const ref of extractSourceReferences(currentContent)){
        // An invalid old reference may be removed, but cannot be retained.
        try{allowed.add(canonicalSource(ref))}catch{}
      }
    }
    const sources=new Map()
    const contentReferences=extractSourceReferences(content)
    for(const ref of contentReferences){
      if(!hasSourceLink(content,canonicalSource(ref)))throw new Error('来源必须使用可点击的 Wiki 或 Markdown 链接，不能只写普通路径: '+ref)
    }
    for(const ref of [...candidateLogs,...contentReferences]){
      const source=resolveProjectSource(config,paths,ref)
      if(!allowed.has(source.relative))throw new Error('未经候选证据或原有知识授权的来源: '+source.relative)
      sources.set(source.relative,{...source,hash:hashText(readText(source.path))})
    }
    const extra=snapshot?.extraSourceHashes||[]
    for(const source of sources.values()){
      const prior=extra.find(e=>e.path===source.path)
      if(prior&&prior.hash!==source.hash)throw new Error('来源在处理期间发生变化: '+source.relative)
    }
    if(snapshot)snapshot.extraSourceHashes=[...extra,...[...sources.values()].filter(s=>!extra.some(e=>e.path===s.path))]
    return {ok:true,sources:[...sources.values()]}
  }catch(error){return {ok:false,reason:String(error.message||error)}}
}
