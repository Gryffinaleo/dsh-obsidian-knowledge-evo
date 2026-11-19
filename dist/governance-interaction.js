import { readReviews, saveReview, decisionInput } from './governance-store.js'
import { withGovernanceLock } from './governance-lock.js'
import { createModelStage, finishModelStage } from './model-stage.js'
import { hashText, makeUserMessage, readText, verifySourceSnapshot } from './utils.js'
import { scanKnowledgeCorpus } from './retrieval.js'
import { prepareGovernanceProposal, governanceReviewFingerprint } from './governance-runner.js'
import { knowledgeClaimUnits } from './claim-audit.js'

const APPROVE='批准上述内容，仅本次写入'
const DEFER='暂缓处理'
const REJECT='不纳入知识库'

function questionService(ctx){return ctx.get?.('userQuestions')??ctx.userQuestions}

export function reviewSignature(record){
  return governanceReviewFingerprint(record)
}

function reviewDetail(record,proposal){
  const evidence=(record.evidence||[]).map(item=>`- ${item.source_log}\n  > ${item.excerpt}`).join('\n')||'无'
  const target=proposal.relation.primary_target?proposal.corpus.pages.find(page=>page.relative===proposal.relation.primary_target):null
  const claims=knowledgeClaimUnits(proposal.plan.proposed_content)
  const checked=new Map((proposal.validation.claim_checks||[]).map(item=>[item.claim_id,item]))
  const detail=[
    `# 知识治理事项：${record.candidate?.topic||'未命名候选'}`,
    `事项 ID：${record.review_id}`,
    '',
    '## 候选方向',record.candidate?.statement||'无','',
    ...(record.proposal_instruction?['## 你要求的修改方向',record.proposal_instruction,'']:[]),
    '## 原始证据',evidence,'',
    '## 未通过自动校验的原因',record.reason||'需要人工判断','',
    '## 本次拟执行的修改',
    `动作：${proposal.plan.action}`,
    `目标：${proposal.plan.target}`,
    `说明：${proposal.plan.change_summary}`,'',
    '## 本次方案的独立校验',
    `结果：${proposal.validation.verdict}`,
    proposal.validation.reason,
    ...(proposal.validation.semantic_alignment?[`语义关系复核：${proposal.validation.semantic_alignment.reason}`]:[]),
    ...(proposal.validation.internal_consistency?[`整页一致性复核：${proposal.validation.internal_consistency.reason}`]:[]),
    ...(proposal.validation.risk_flags||[]).map(flag=>`- ${flag}`),'',
    '## 逐条证据核对',...claims.map(item=>{
      const result=checked.get(item.id)
      return `${item.id}. ${item.text}\n${result?result.evidence.map(ref=>`   - ${ref.source_log}：${ref.quote}`).join('\n'):'   - 尚无可通过的逐条校验'}`
    }),'',
    '## 当前正文',target?.text||'目标文件目前不存在，将新建。','',
    '## 批准后拟写入的完整正文',proposal.plan.proposed_content,'',
    `拟写入正文 SHA-256：${hashText(proposal.plan.proposed_content)}`,'',
    '批准仅适用于上面显示的目标和正文。来源、知识库、规则或拟写内容变化后必须重新审批；批准后仍需通过独立校验。',
  ].join('\n')
  if(detail.length>60000)throw new Error('拟议修改过长，无法在审批卡片完整展示；本次不执行写入')
  return detail
}

export function reviewDecision(answer){
  const item=answer?.answers?.find(v=>v.id==='knowledge-governance')
  if(!item)return null
  const custom=typeof item.custom==='string'?item.custom.trim():''
  if(custom)return {decision:'revision_request',decision_note:custom}
  const selected=item.selected||[]
  if(selected.includes(APPROVE))return {decision:'approve_exact',decision_note:''}
  if(selected.includes(REJECT))return {decision:'keep_current',decision_note:'人工决定暂不将本事项纳入知识库。'}
  if(selected.includes(DEFER))return {decision:'defer',decision_note:''}
  return null
}

export async function askGovernanceReview(ctx,config,paths,workspace,entry,signal,isStopped=()=>false,currentGovernance=()=>null){
  const questions=questionService(ctx)
  if(typeof questions?.ask!=='function')return {status:'unavailable',reason:'Harness 未提供 userQuestions 服务'}
  const original=entry.record,signature=reviewSignature(original)
  const sessionId=`ke-review-${Date.now()}-${Math.random().toString(36).slice(2,7)}`
  let agent,disposeTool,disposeRestriction,startTimer,abortListener
  try{
    const governance=currentGovernance()
    if(!governance?.plan||!governance?.validation)throw new Error('治理规则不可用，不能展示可执行方案')
    const proposal=await prepareGovernanceProposal(ctx,config,paths,governance,workspace,original)
    if(signal?.aborted||isStopped())return {status:'stopped'}
    if(proposal.validation.verdict!=='pass')return {status:'validation_failed',reason:'拟议正文独立校验未通过，已停止展示审批卡片: '+proposal.validation.reason}
    const detail=reviewDetail(original,proposal)
    agent=await createModelStage(ctx,config,workspace,sessionId,{interactive:true})
    if(signal?.aborted||isStopped())return {status:'stopped'}
    if(typeof agent.ctx?.tools?.restrict!=='function')throw new Error('Harness 缺少工具隔离能力')
    disposeRestriction=agent.ctx.tools.restrict({allow:[]})
    let toolStarted=false,expired=false,settled=false,resolveAnswer
    const answerReady=new Promise(resolve=>{resolveAnswer=value=>{if(!settled){settled=true;resolve(value)}}})
    abortListener=()=>resolveAnswer({status:'stopped'})
    signal?.addEventListener('abort',abortListener,{once:true})
    startTimer=setTimeout(()=>{
      if(!toolStarted){expired=true;resolveAnswer({status:'unavailable',reason:'治理提问工具未在模型阶段时限内启动'})}
    },config.modelStageTimeoutMs||180000)
    disposeTool=agent.ctx.tools.register({
      name:'knowledge_governance_request',
      description:'向用户展示当前知识治理事项并等待明确选择；这是本会话唯一需要调用的工具。',
      parameters:{type:'object',properties:{},required:[]},
      output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:String(value)}]},
      async execute(){
        if(expired||signal?.aborted||isStopped())return '治理提问已取消'
        if(toolStarted)return '治理提问已经发起'
        toolStarted=true;clearTimeout(startTimer)
        try{
          const answer=await questions.ask({
            agent,signal,
            questions:[{
              id:'knowledge-governance',header:'知识治理',
              question:'是否批准上面显示的最终正文，仅执行本次写入？',
              detail,
              options:[
                ...(proposal.validation.verdict==='pass'?[{label:APPROVE,description:'仅写入卡片所示目标与完整正文；变化后重新审批。'}]:[]),
                {label:DEFER,description:'保留待办，稍后再决定。'},
                {label:REJECT,description:'记录不纳入的决定，不写知识。'},
              ],
            }],
          })
          resolveAnswer({status:'answered',answer})
          return '已收到人工治理选择'
        }catch(error){
          resolveAnswer({status:'unavailable',reason:String(error)})
          return '交互式治理暂不可用，治理文件仍保留待办'
        }
      },
    })
    agent.followup(makeUserMessage('请立即调用 knowledge_governance_request 展示待人工治理事项。不要自行决定，也不要调用其他工具。','knowledge-evolution-plugin'))
    const response=await answerReady
    if(response.status!=='answered')return response
    const answer=response.answer
    const decision=reviewDecision(answer)
    if(!decision)return {status:'skipped'}
    return await withGovernanceLock(paths,async()=>{
      if(signal?.aborted||isStopped())return {status:'stopped'}
      const fresh=readReviews(paths).find(item=>item.record.review_id===original.review_id)
      if(!fresh||fresh.record.status!=='pending'||reviewSignature(fresh.record)!==signature)return {status:'stale'}
      const input=decisionInput(readText(fresh.mdPath))
      if(input.review_id!==original.review_id||input.decision)return {status:'stale'}
      if(decision.decision==='revision_request'){
        saveReview(paths,fresh,{...fresh.record,proposal_instruction:decision.decision_note,last_error:''},{preserveInput:false})
        return {status:'revision_requested',review_id:original.review_id}
      }
      if(decision.decision==='approve_exact'){
        if(proposal.validation.verdict!=='pass')return {status:'unavailable',reason:'逐条证据校验未通过，不能批准写入'}
        const source=verifySourceSnapshot(proposal.snapshot)
        if(!source.ok||scanKnowledgeCorpus(config,paths).fingerprint!==proposal.corpus_fingerprint||
          hashText(JSON.stringify(currentGovernance()))!==proposal.governance_fingerprint)return {status:'stale'}
        const approved_plan={plan:proposal.plan,plan_hash:proposal.plan_hash,review_fingerprint:signature,source_fingerprint:proposal.source_fingerprint,
          corpus_fingerprint:proposal.corpus_fingerprint,governance_fingerprint:proposal.governance_fingerprint,
          approved_at:new Date().toISOString()}
        saveReview(paths,fresh,{...fresh.record,decision:'approve_exact',decision_note:'',approved_plan},{preserveInput:false})
        return {status:'decided',review_id:original.review_id,decision:'approve_exact',plan_hash:proposal.plan_hash}
      }
      saveReview(paths,fresh,{...fresh.record,...decision,approved_plan:null},{preserveInput:false})
      return {status:'decided',review_id:original.review_id,decision:decision.decision}
    })
  }catch(error){
    if(signal?.aborted||isStopped())return {status:'stopped'}
    console.warn('[knowledge-evolution] 交互式治理暂不可用，保留 Markdown 待办 | review='+original.review_id,error)
    return {status:'unavailable',reason:String(error)}
  }finally{
    clearTimeout(startTimer)
    if(abortListener)signal?.removeEventListener('abort',abortListener)
    if(agent)await finishModelStage(ctx,config,sessionId,agent,disposeTool,disposeRestriction)
  }
}

export function startGovernanceInteraction(ctx,config,paths,workspace,currentGovernance){
  if(typeof questionService(ctx)?.ask!=='function'){
    console.warn('[knowledge-evolution] Harness 未提供 userQuestions，人工治理继续使用 Markdown')
  }
  let stopped=false,running=false,controller=null
  const attempted=new Map()
  async function scan(){
    if(stopped||running)return
    if(typeof questionService(ctx)?.ask!=='function')return
    running=true
    try{
      const entry=await withGovernanceLock(paths,async()=>readReviews(paths).find(item=>{
        const record=item.record
        if(record.status!=='pending')return false
        const input=decisionInput(readText(item.mdPath))
        return !input.decision&&Date.now()>=(attempted.get(reviewSignature(record))||0)
      }))
      if(!entry)return
      attempted.set(reviewSignature(entry.record),Infinity)
      controller=new AbortController()
      const result=await askGovernanceReview(ctx,config,paths,workspace,entry,controller.signal,()=>stopped,currentGovernance)
      if(result.status==='stale')attempted.delete(reviewSignature(entry.record))
      if(result.status==='unavailable')attempted.set(reviewSignature(entry.record),Date.now()+60000)
      if(result.status==='validation_failed'){
        attempted.set(reviewSignature(entry.record),Date.now()+300000)
        console.warn('[knowledge-evolution] 治理草案校验未通过，五分钟后重新尝试 | review='+entry.record.review_id+' | '+result.reason)
      }
    }catch(error){console.error('[knowledge-evolution] 交互式治理扫描失败',error)}
    finally{controller=null;running=false}
  }
  const startup=setTimeout(()=>void scan(),1800)
  const timer=setInterval(()=>void scan(),15000)
  return ()=>{stopped=true;controller?.abort();clearTimeout(startup);clearInterval(timer)}
}
