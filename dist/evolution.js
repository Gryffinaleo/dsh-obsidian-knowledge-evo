import { scanKnowledgeCorpus, retrieveWithMetadata } from './retrieval.js'
import { analyzeRelation } from './semantic-analysis.js'
import { generatePlan } from './knowledge-plan.js'
import { validatePlan } from './validator.js'
import { executeEligibleAction } from './knowledge-update.js'
import { verifySourceSnapshot } from './utils.js'

// Serialize the whole read/decide/validate/write chain, including model waits.
const queues=globalThis[Symbol.for('knowledge-evolution.evolution-queues.v1')]??=new Map()
export async function withEvolutionQueue(vaultPath, work) {
  const previous=queues.get(vaultPath)||Promise.resolve()
  const next=previous.catch(()=>{}).then(work)
  queues.set(vaultPath,next)
  try{return await next}finally{if(queues.get(vaultPath)===next)queues.delete(vaultPath)}
}

export function evolveCandidate(ctx,config,paths,governance,workspace,snapshot,candidate,isStopped=()=>false) {
  return withEvolutionQueue(config.vaultPath,async()=>{
    const check=()=>{
      if(isStopped())throw new Error('知识进化任务已停止')
      const source=verifySourceSnapshot(snapshot)
      if(!source.ok)throw new Error('原始资料已变化: '+source.reason)
    }
    check()
    const corpus=scanKnowledgeCorpus(config,paths)
    const {pages,metadata}=retrieveWithMetadata(config,candidate,corpus)
    const relation=await analyzeRelation(ctx,config,governance.relation,snapshot,candidate,pages,workspace,metadata)
    check()
    let plan=await generatePlan(ctx,config,governance.plan,snapshot,candidate,relation,pages,workspace)
    check()
    let validation=await validatePlan(ctx,config,governance.validation,snapshot,candidate,relation,plan,pages,workspace)
    check()
    // A draft with a fixable unsupported claim should get one grounded revision
    // before it becomes a human review. The independent validator must check
    // the entire revised page again; a failed revision still goes to review.
    if(['REWRITE_KNOWLEDGE','CREATE_KNOWLEDGE'].includes(plan.action)&&
      ['manual_review','reject'].includes(validation.verdict)){
      const previous={plan,validation}
      plan=await generatePlan(ctx,config,governance.plan,snapshot,candidate,relation,pages,workspace,null,previous)
      check()
      validation=await validatePlan(ctx,config,governance.validation,snapshot,candidate,relation,plan,pages,workspace)
      check()
    }
    if(scanKnowledgeCorpus(config,paths).fingerprint!==corpus.fingerprint)throw new Error('知识库在判断期间发生变化，需要重新检索和判断')
    const execution=await executeEligibleAction({config,paths,snapshot,candidate,relation,plan,validation,ctx,workspace})
    return {relation,plan,validation,execution}
  })
}
