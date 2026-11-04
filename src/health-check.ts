import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createModelStage, waitForModelStage, finishModelStage } from './model-stage.js'
import { basename, join, relative, resolve } from 'node:path'
import { extractSourceReferences, resolveProjectSource } from './source-reference.js'
import { archiveInternalSession,
  hashText, makeStringTool, makeUserMessage, nowIso, readText, rel, pathWithin,
  writeTextAtomic,
  validateKnowledgeDocument, walkMarkdownFiles, writeJsonAtomic,
} from './utils.js'

const HEALTH_TYPES = new Set([
  'near_duplicate',
  'semantic_conflict',
  'fragmented_topic',
  'mixed_topics',
  'project_log_style',
  'unsupported_synthesis',
  'governance_risk',
])
const SEVERITIES = new Set(['P0','P1','P2'])

function zonedParts(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date)
  const obj = Object.fromEntries(parts.map(p => [p.type, p.value]))
  return { year: Number(obj.year), month: Number(obj.month), day: Number(obj.day) }
}
function periodString(year, month) {
  return `${year}-${String(month).padStart(2,'0')}`
}
function previousMonth(parts) {
  const d = new Date(Date.UTC(parts.year, parts.month - 1, 1))
  d.setUTCMonth(d.getUTCMonth() - 1)
  return periodString(d.getUTCFullYear(), d.getUTCMonth() + 1)
}
function currentMonth(parts) {
  return periodString(parts.year, parts.month)
}
function nextMonth(period) {
  const [year,month]=period.split('-').map(Number)
  return periodString(month===12?year+1:year,month===12?1:month+1)
}
function statePath(paths) { return join(paths.HEALTH, 'state.json') }
function baselinePath(paths) { return join(paths.HEALTH, '知识库基线健康检查.md') }
function monthlyPath(paths, period) { return join(paths.HEALTH, `${period}_知识库健康检查.md`) }

function loadState(paths) {
  const path = statePath(paths)
  if (!existsSync(path)) return {}
  try { return JSON.parse(readText(path)) } catch { return {} }
}
function saveState(paths, state) { writeJsonAtomic(statePath(paths), state) }

export function computeDueHealthCheck(config, paths, now = new Date()) {
  if (!config.healthCheckEnabled) return null
  const parts = zonedParts(now, config.timezone)
  const current = currentMonth(parts)
  const state = loadState(paths)

  if (!existsSync(baselinePath(paths)) || !state.baseline_period) {
    return { check_type: 'baseline', period: current, report_path: baselinePath(paths) }
  }

  const previous=previousMonth(parts)
  const latestDue=parts.day>=config.healthCheckNotBeforeDay
    ? previous : previousMonth({year:Number(previous.slice(0,4)),month:Number(previous.slice(5)),day:1})
  if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(state.baseline_period))throw new Error('健康检查基线月份状态无效')
  for(let period=state.baseline_period;period<=latestDue;period=nextMonth(period)){
    if(!existsSync(monthlyPath(paths,period)))return {check_type:'monthly',period,report_path:monthlyPath(paths,period)}
  }
  return null
}

function extractWikiLinks(text) {
  const out = []
  const re = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/gu
  let m
  while ((m = re.exec(text))) out.push(m[1].trim())
  return out
}
export function resolveWikiTarget(config, link) {
  const normalized = link.replace(/\\/g,'/').replace(/^\/+/,'')
  const candidates = []
  if (/^(00Projects|01Knowledge|02Literature)\//u.test(normalized)) {
    candidates.push(resolve(config.vaultPath, ...normalized.split('/')))
    if (!normalized.toLowerCase().endsWith('.md')) candidates.push(resolve(config.vaultPath, ...(normalized + '.md').split('/')))
  } else {
    candidates.push(resolve(config.vaultPath, '01Knowledge', normalized))
    if (!normalized.toLowerCase().endsWith('.md')) candidates.push(resolve(config.vaultPath, '01Knowledge', normalized + '.md'))
  }
  const rootName=normalized.split('/')[0]
  const root=resolve(config.vaultPath,['00Projects','02Literature'].includes(rootName)?rootName:'01Knowledge')
  const safe=candidates.filter(path=>pathWithin(root,path))
  return safe.find(existsSync) || safe[safe.length-1] || null
}

function normalizeBody(text) {
  return text
    .replace(/^---[\s\S]*?---\s*/u,'')
    .replace(/^#.*$/gmu,'')
    .replace(/## 来源与证据[\s\S]*$/u,'')
    .replace(/\s+/gu,'')
    .toLowerCase()
}
function ngrams(s,n=2){
  const out=new Set()
  if(!s)return out
  if(s.length<=n){out.add(s);return out}
  for(let i=0;i<=s.length-n;i++)out.add(s.slice(i,i+n))
  return out
}
function jaccard(a,b){
  if(!a.size&&!b.size)return 1
  let inter=0
  for(const x of a)if(b.has(x))inter++
  const union=a.size+b.size-inter
  return union?inter/union:0
}
function sourceRefs(text) {
  return extractSourceReferences(text)
}
function duplicateItems(values) {
  const seen=new Set(), dup=new Set()
  for(const v of values){ if(seen.has(v))dup.add(v); else seen.add(v) }
  return [...dup]
}

export function collectHealthSnapshot(config, paths) {
  const knowledge = walkMarkdownFiles(paths.KNOWLEDGE)
    .filter(path => basename(path) !== '知识模板.md')
    .map(path => {
      const text = readText(path)
      return {
        path, relative: rel(config.vaultPath,path), title: text.match(/^#\s+(.+)$/mu)?.[1]?.trim() || basename(path,'.md'),
        text, hash: hashText(text), body: normalizeBody(text), sources: sourceRefs(text),
      }
    })
  const historyFiles = existsSync(paths.HISTORY)
    ? walkFiles(paths.HISTORY, '.json')
    : []
  const conflictFiles = existsSync(paths.CONFLICTS)
    ? walkFiles(paths.CONFLICTS, '.json')
    : []

  const fingerprint = hashText([
    ...knowledge.map(p=>`${p.relative}:${p.hash}`),
    ...historyFiles.map(p=>`${rel(config.vaultPath,p)}:${hashText(readFileSync(p))}`),
    ...conflictFiles.map(p=>`${rel(config.vaultPath,p)}:${hashText(readFileSync(p))}`),
  ].sort().join('\n'))

  return { knowledge, historyFiles, conflictFiles, fingerprint }
}

function walkFiles(root, suffix) {
  const out=[], stack=[root]
  while(stack.length){
    const dir=stack.pop()
    for(const e of readdirSync(dir,{withFileTypes:true})){
      if(e.name.startsWith('.'))continue
      const p=join(dir,e.name)
      if(e.isDirectory())stack.push(p)
      else if(e.isFile() && e.name.toLowerCase().endsWith(suffix))out.push(p)
    }
  }
  return out.sort((a,b)=>a.localeCompare(b,'zh-CN'))
}

export function deterministicHealthIssues(config, paths, snapshot) {
  const issues=[]
  const exactMap=new Map()
  const retiredTargets=new Set()
  for(const path of snapshot.historyFiles){
    try{
      const item=JSON.parse(readText(path))
      if(item?.status!=='committed')continue
      if(item.action==='ARCHIVE_KNOWLEDGE'){
        const archive=resolve(config.vaultPath,...String(item.archived_path||'').split('/'))
        if(/^01Knowledge\/[^/]+\.md$/u.test(item.target||'')&&pathWithin(paths.RUNTIME,archive)&&existsSync(archive)&&
          hashText(readText(archive))===item.before_hash)retiredTargets.add(item.target)
        continue
      }
      if(item.action!=='MANUAL_CONSOLIDATION')continue
      const successor=resolve(config.vaultPath,...String(item.merged_into||'').split('/'))
      const archive=resolve(config.vaultPath,...String(item.archived_path||'').split('/'))
      if(/^01Knowledge\/[^/]+\.md$/u.test(item.target||'')&&pathWithin(paths.KNOWLEDGE,successor)&&
        pathWithin(paths.HISTORY,archive)&&existsSync(successor)&&existsSync(archive))retiredTargets.add(item.target)
    }catch{}
  }

  for(const page of snapshot.knowledge){
    const doc=validateKnowledgeDocument(page.text)
    if(!doc.ok){
      issues.push({severity:'P0',type:'invalid_knowledge_document',pages:[page.relative],summary:doc.reason,recommendation:'修复知识文件结构后再参与自动更新。'})
    }
    if(page.body.length<25){
      issues.push({severity:'P2',type:'thin_knowledge',pages:[page.relative],summary:'知识正文过短，可能只是标题或未完成条目。',recommendation:'确认是否需要补充、合并或删除。'})
    }
    const dupSources=duplicateItems(page.sources)
    if(dupSources.length){
      issues.push({severity:'P2',type:'duplicate_source_reference',pages:[page.relative],summary:`存在重复来源引用：${dupSources.join('、')}`,recommendation:'去重来源引用。'})
    }
    for(const source of page.sources){
      try{resolveProjectSource(config,paths,source)}catch(error){
        issues.push({severity:'P1',type:'broken_source',pages:[page.relative],summary:`来源不存在或路径不安全：${source}`,recommendation:'核对来源链接和原始资料路径。'})
      }
    }
    for(const link of extractWikiLinks(page.text)){
      if(link.startsWith('00Projects/')||link.startsWith('02Literature/'))continue // Project and literature citations are checked by the shared source validator above.
      const target=resolveWikiTarget(config,link)
      if(!target||!existsSync(target)){
        issues.push({severity:'P1',type:'broken_link',pages:[page.relative],summary:`内部链接不存在：${link}`,recommendation:'确认来源或知识页面是否已移动、重命名或删除。'})
      }
    }
    const key=page.body
    if(key){
      const list=exactMap.get(key)||[]
      list.push(page.relative)
      exactMap.set(key,list)
    }
  }

  for(const pages of exactMap.values()){
    if(pages.length>1){
      issues.push({severity:'P1',type:'exact_duplicate',pages,summary:'多个知识页面正文完全重复。',recommendation:'人工确认是否应合并，健康检查不自动删除。'})
    }
  }

  // 近似重复候选，供报告和 LLM 重点检查
  const nearPairs=[]
  for(let i=0;i<snapshot.knowledge.length;i++){
    const a=snapshot.knowledge[i], ag=ngrams(a.body,2)
    for(let j=i+1;j<snapshot.knowledge.length;j++){
      const b=snapshot.knowledge[j], score=jaccard(ag,ngrams(b.body,2))
      if(score>=config.healthNearDuplicateThreshold){
        nearPairs.push({a:a.relative,b:b.relative,score:Number(score.toFixed(4))})
      }
    }
  }

  for(const path of snapshot.conflictFiles){
    try{
      const data=JSON.parse(readText(path))
      if(['pending','processing','failed_retriable'].includes(data?.status)){
        issues.push({severity:'P1',type:'pending_manual_review',pages:[data.relation?.primary_target].filter(Boolean),summary:`存在待人工治理事项：${rel(config.vaultPath,path)}`,recommendation:'人工确认冲突、替代或低置信度判断。'})
      }
    }catch{
      issues.push({severity:'P1',type:'invalid_conflict_record',pages:[],summary:`治理记录无法解析：${rel(config.vaultPath,path)}`,recommendation:'检查该运行记录是否损坏。'})
    }
  }

  for(const path of snapshot.historyFiles){
    try{
      const data=JSON.parse(readText(path))
      if(['rolled_back','rollback_conflict','prepared'].includes(data?.status)){
        issues.push({severity:'P1',type:'rolled_back_update',pages:[data.target||data.target_relative].filter(Boolean),summary:`发现未完成或异常事务（${data.status}）：${rel(config.vaultPath,path)}`,recommendation:'检查失败原因，确认知识页面目前状态。'})
      }
      if(data?.target){
        const target=resolve(config.vaultPath,...String(data.target).split('/'))
        if(!existsSync(target)&&!retiredTargets.has(data.target)){
          issues.push({severity:'P2',type:'history_target_missing',pages:[data.target],summary:'历史记录指向的知识文件已不存在。',recommendation:'确认是否为人工删除或重命名，并保留可追溯关系。'})
        }
      }
    }catch{
      issues.push({severity:'P2',type:'invalid_history_record',pages:[],summary:`历史记录无法解析：${rel(config.vaultPath,path)}`,recommendation:'检查历史记录完整性。'})
    }
  }

  return {issues, nearPairs}
}

function sourceContext(config, page) {
  const lines=[]
  for(const ref of page.sources.slice(0,3)){
    try{
      const source=resolveProjectSource(config,{PROJECTS:join(config.vaultPath,'00Projects'),LITERATURE:join(config.vaultPath,'02Literature')},ref)
      const text=readText(source.path).slice(0,1600)
      lines.push(`来源 ${ref}\n${text}`)
    }catch{}
  }
  return lines.join('\n\n')
}

function healthContract() {
  return [
    'payload_json 必须是 JSON 字符串；解析后的完整结构为：',
    '{"issues":[{"severity":"P0 | P1 | P2","type":"固定枚举值","pages":["01Knowledge/本批页面.md"],"summary":"至少8字符的单个字符串","recommendation":"至少6字符的单个字符串"}]}',
    `type 只允许：${[...HEALTH_TYPES].join(' / ')}。issues 最多 30 项；没有问题时提交 {"issues":[]}。`,
    'severity、type、summary、recommendation 都必须是 string；summary 和 recommendation 是正式字段，禁止改用 description、reason、detail，禁止使用数组、对象或 null。',
    'pages 必须是字符串数组，且每个路径必须逐字等于本批提供的 01Knowledge 页面路径；允许空数组。',
  ].join('\n')
}

function semanticPrompt(governance, config, pages, nearPairs) {
  const pageText=pages.map((p,i)=>[
    `===== 页面 ${i+1} =====`,
    `路径：${p.relative}`,
    `标题：${p.title}`,
    p.text.slice(0,config.healthMaxCharsPerPage),
    p.sources.length ? `\n【来源摘录】\n${sourceContext(config,p)}` : '',
  ].join('\n')).join('\n\n')

  const pairs=nearPairs.length
    ? nearPairs.map(p=>`${p.a} <> ${p.b} | lexical_score=${p.score}`).join('\n')
    : '无。'

  return [
    '这是知识库健康检查的语义审计阶段。',
    '你只能识别问题，不能修改任何文件。',
    '不要为了凑数量制造问题；没有问题可以提交空数组。',
    '重点检查：近似重复、同条件冲突、主题过碎、单页混入多个无关主题、项目流水账式写法、当前综合与来源明显不匹配。',
    '对于表面矛盾，必须先判断是否只是适用范围不同。',
    'severity 只能是 P0/P1/P2。',
    'type 只能是：near_duplicate / semantic_conflict / fragmented_topic / mixed_topics / project_log_style / unsupported_synthesis / governance_risk。',
    '唯一正式输出方式是调用 knowledge_health_submit。',
    healthContract(),
    '',
    '【治理规则】', governance,
    '',
    '【近似候选】',pairs,
    '',
    '【知识页面】',pageText,
  ].join('\n')
}

function parseHealthSubmission(payloadJson, allowedPages) {
  if(typeof payloadJson!=='string')return {ok:false,reason:'payload_json 必须是 JSON 字符串'}
  let raw
  try{raw=JSON.parse(payloadJson)}catch{return {ok:false,reason:'payload_json 不是合法 JSON'}}
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return {ok:false,reason:'payload_json 解析结果必须是对象'}
  if(!Array.isArray(raw.issues))return {ok:false,reason:'issues 必须是数组'}
  if(raw.issues.length>30)return {ok:false,reason:'单批 issues 过多'}
  const allowed=new Set(allowedPages)
  const issues=[]
  for(let i=0;i<raw.issues.length;i++){
    const item=raw.issues[i]
    if(!item||typeof item!=='object'||Array.isArray(item))return {ok:false,reason:`issue[${i}] 必须是对象`}
    if(typeof item.severity!=='string')return {ok:false,reason:`issue[${i}].severity 必须是字符串`}
    if(typeof item.type!=='string')return {ok:false,reason:`issue[${i}].type 必须是字符串`}
    if(!SEVERITIES.has(item.severity))return {ok:false,reason:`issue[${i}] severity 不合法`}
    if(!HEALTH_TYPES.has(item.type))return {ok:false,reason:`issue[${i}] type 不合法`}
    if(!Array.isArray(item.pages))return {ok:false,reason:`issue[${i}].pages 必须是字符串数组`}
    for(let j=0;j<item.pages.length;j++)if(typeof item.pages[j]!=='string')return {ok:false,reason:`issue[${i}].pages[${j}] 必须是字符串`}
    if(item.pages.some(v=>!v.trim()))return {ok:false,reason:`issue[${i}].pages 不得包含空路径`}
    const pages=[...new Set(item.pages.map(v=>v.trim()).filter(Boolean))]
    if(pages.some(p=>!allowed.has(p)))return {ok:false,reason:`issue[${i}] 引用了本批次之外的页面`}
    if(typeof item.summary!=='string')return {ok:false,reason:`issue[${i}].summary 必须是字符串，不得改用 description/reason/detail`}
    if(typeof item.recommendation!=='string')return {ok:false,reason:`issue[${i}].recommendation 必须是字符串`}
    const summary=item.summary.trim()
    const recommendation=item.recommendation.trim()
    if(summary.length<8)return {ok:false,reason:`issue[${i}].summary 至少需要 8 个字符`}
    if(recommendation.length<6)return {ok:false,reason:`issue[${i}].recommendation 至少需要 6 个字符`}
    issues.push({severity:item.severity,type:item.type,pages,summary,recommendation})
  }
  return {ok:true,value:issues}
}

async function semanticBatch(ctx, config, governance, pages, nearPairs, workspace) {
  if(!pages.length)return []
  const sessionId=`ke-health-${Date.now()}-${Math.random().toString(36).slice(2,7)}`
  const agent=await createModelStage(ctx,config,workspace,sessionId)
  let submitted=null, attempts=0, disposeRestriction
  let disposeTool
  try{
  if(typeof agent?.ctx?.tools?.restrict!=='function'){
    throw new Error('Harness 缺少工具隔离能力，禁止启动生成式任务')
  }
  disposeRestriction=agent.ctx.tools.restrict({allow:[]})
  disposeTool=agent.ctx.tools.register(makeStringTool({
    name:'knowledge_health_submit',
    description:`这是知识健康问题的唯一正式提交方式。\n${healthContract()}`,
    execute(args){
      attempts++
      if(attempts>3)return 'REJECTED: 提交次数超过上限'
      const parsed=parseHealthSubmission(args?.payload_json,pages.map(p=>p.relative))
      if(!parsed.ok)return `REJECTED: ${parsed.reason}`
      submitted=parsed.value
      return `ACCEPTED: issues=${submitted.length}`
    }
  }))
    agent.followup(makeUserMessage(semanticPrompt(governance,config,pages,nearPairs),'knowledge-evolution-plugin'))
    await waitForModelStage(agent,config,sessionId)
    if(submitted===null)throw new Error('健康检查 Agent 未提交合法结果')
    return submitted
  }finally{
    await finishModelStage(ctx,config,sessionId,agent,disposeTool,disposeRestriction)
  }
}

function dedupeIssues(issues){
  const map=new Map()
  for(const item of issues){
    const key=hashText(JSON.stringify([item.severity,item.type,[...(item.pages||[])].sort(),item.summary]))
    if(!map.has(key))map.set(key,item)
  }
  return [...map.values()]
}

function severityRank(v){return v==='P0'?0:v==='P1'?1:2}

function renderReport(due, snapshot, deterministic, semantic) {
  const issues=dedupeIssues([...deterministic.issues,...semantic]).sort((a,b)=>severityRank(a.severity)-severityRank(b.severity))
  const counts={P0:0,P1:0,P2:0}
  for(const i of issues)counts[i.severity]++

  const sections=issues.length
    ? issues.map((item,idx)=>[
        `### ${idx+1}. [${item.severity}] ${item.type}`,
        '',
        item.summary,
        '',
        item.pages?.length ? `涉及页面：${item.pages.map(p=>`\`${p}\``).join('、')}` : '涉及页面：无特定页面',
        '',
        `建议：${item.recommendation}`,
      ].join('\n')).join('\n\n')
    : '本次未发现需要报告的确定性或语义治理问题。'

  return `---
type: knowledge_health_check
check_type: ${due.check_type}
period: ${due.period}
generated_at: ${nowIso()}
mode: readonly
status: completed
---

# 知识库健康检查

## 本次范围

- 检查类型：${due.check_type === 'baseline' ? '首次基线检查' : '月度检查'}
- 对应期间：${due.period}
- 当前知识页面：${snapshot.knowledge.length}
- 历史记录：${snapshot.historyFiles.length}
- 治理记录：${snapshot.conflictFiles.length}
- 模式：只读

## 风险概览

- P0：${counts.P0}
- P1：${counts.P1}
- P2：${counts.P2}

## 检查结果

${sections}

## 近似页面候选

${deterministic.nearPairs.length
  ? deterministic.nearPairs.map(p=>`- \`${p.a}\` ↔ \`${p.b}\`，词面相似度 ${p.score}`).join('\n')
  : '- 无达到阈值的近似候选。'}

## 治理原则

本报告只发现问题，不自动执行全库合并、删除或大规模重写。需要修改的事项应重新进入正常的知识更新或人工治理流程。
`
}

export async function runHealthCheck(ctx, config, paths, governance, workspace, due, isStopped=()=>false) {
  const before=collectHealthSnapshot(config,paths)
  const deterministic=deterministicHealthIssues(config,paths,before)
  const semantic=[]
  const compared=new Set()

  for(let i=0;i<before.knowledge.length;i+=config.healthSemanticBatchSize){
    if(isStopped())throw new Error('健康检查已停止')
    const pages=before.knowledge.slice(i,i+config.healthSemanticBatchSize)
    const pageSet=new Set(pages.map(p=>p.relative))
    const pairs=deterministic.nearPairs.filter(p=>pageSet.has(p.a)&&pageSet.has(p.b))
    for(const p of pairs)compared.add(JSON.stringify([p.a,p.b]))
    semantic.push(...await semanticBatch(ctx,config,governance,pages,pairs,workspace))
  }

  const byPath=new Map(before.knowledge.map(p=>[p.relative,p]))
  for(const pair of deterministic.nearPairs){
    if(isStopped())throw new Error('健康检查已停止')
    if(compared.has(JSON.stringify([pair.a,pair.b])))continue
    semantic.push(...await semanticBatch(ctx,config,governance,[byPath.get(pair.a),byPath.get(pair.b)],[pair],workspace))
  }

  const after=collectHealthSnapshot(config,paths)
  if(isStopped())throw new Error('健康检查已停止')
  if(after.fingerprint!==before.fingerprint){
    throw new Error('健康检查期间知识库或治理记录发生变化，本次结果作废，稍后重试')
  }

  const report=renderReport(due,before,deterministic,semantic)
  writeTextAtomic(due.report_path,report)

  const state=loadState(paths)
  if(due.check_type==='baseline')state.baseline_period=due.period
  state.last_completed_at=nowIso()
  state.last_check_type=due.check_type
  state.last_period=due.period
  saveState(paths,state)

  console.log(`[knowledge-evolution] 健康检查完成 | type=${due.check_type} | period=${due.period} | report=${rel(config.vaultPath,due.report_path)}`)
  return {report:due.report_path,deterministic:deterministic.issues.length,semantic:semantic.length}
}

export function startHealthScheduler(ctx,config,paths,governance,workspace){
  if(!config.healthCheckEnabled){
    console.log('[knowledge-evolution] 健康检查已禁用')
    return ()=>{}
  }
  let running=false,stopped=false
  const currentGovernance=typeof governance==='function'?governance:()=>governance
  async function tick(){
    if(running||stopped)return
    running=true
    try{const due=computeDueHealthCheck(config,paths);if(due)await runHealthCheck(ctx,config,paths,currentGovernance(),workspace,due,()=>stopped)}
    catch(error){console.error('[knowledge-evolution] health check failed',error)}
    finally{running=false}
  }
  const startup=setTimeout(()=>void tick(),2500)
  const interval=setInterval(()=>void tick(),config.healthCheckIntervalMs)
  return ()=>{stopped=true;clearTimeout(startup);clearInterval(interval)}
}
