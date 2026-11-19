import { DEFAULTS } from './config.js'
import { resolve } from 'node:path'

// Shared across plugin reloads. All automatic model stages in a vault take
// the same permit, including extraction, governance proposals and health checks.
const registryKey=Symbol.for('knowledge-evolution.model-stages.v1')
const registry=globalThis[registryKey]??= {lanes:new Map(),scopes:new WeakMap(),handles:new WeakMap()}
function scopeFor(ctx){
  let scope=registry.scopes.get(ctx)
  if(!scope){scope={controller:new AbortController(),stages:new Set()};registry.scopes.set(ctx,scope)}
  return scope
}
function stoppedError(){return new Error('插件已卸载，模型阶段已取消')}
export function startModelStages(ctx){
  const old=registry.scopes.get(ctx)
  if(!old||old.controller.signal.aborted)registry.scopes.set(ctx,{controller:new AbortController(),stages:new Set()})
}
async function untilAbort(promise,signal){
  let abort
  try{return await Promise.race([promise,new Promise((_resolve,reject)=>{
    abort=()=>reject(stoppedError())
    signal.addEventListener('abort',abort,{once:true})
    if(signal.aborted)abort()
  })])}finally{signal.removeEventListener('abort',abort)}
}
function acquire(vaultPath,signal){
  const key=resolve(vaultPath).toLowerCase()
  let lane=registry.lanes.get(key)
  if(!lane){lane={busy:false,waiting:[]};registry.lanes.set(key,lane)}
  return new Promise((accept,reject)=>{
    const item={start(){
      signal.removeEventListener('abort',abort)
      lane.busy=true
      let released=false
      accept(()=>{
        if(released)return
        released=true;lane.busy=false
        const next=lane.waiting.shift()
        if(next)next.start()
        else registry.lanes.delete(key)
      })
    }}
    const abort=()=>{
      lane.waiting=lane.waiting.filter(entry=>entry!==item)
      if(!lane.busy&&!lane.waiting.length)registry.lanes.delete(key)
      reject(stoppedError())
    }
    if(signal.aborted){abort();return}
    signal.addEventListener('abort',abort,{once:true})
    if(lane.busy)lane.waiting.push(item)
    else item.start()
  })
}

export function stopModelStages(ctx){
  const scope=scopeFor(ctx)
  scope.controller.abort()
  for(const stage of scope.stages){
    if(stage.agent)void finishModelStage(ctx,stage.config,stage.sessionId,stage.agent)
    else{stage.abandoned=true;stage.release();scope.stages.delete(stage)}
  }
}

function timeoutMs(config){
  const value=config?.modelStageTimeoutMs
  return Number.isInteger(value)&&value>0&&value<=2147483647?value:DEFAULTS.modelStageTimeoutMs
}

export async function withTimeout(operation,ms,label){
  let timer
  try{
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_resolve,reject)=>{timer=setTimeout(()=>{
        const error=new Error(`模型阶段超时: ${label} (${ms}ms)`)
        error.code='MODEL_STAGE_TIMEOUT'
        reject(error)
      },ms)}),
    ])
  }finally{clearTimeout(timer)}
}

export async function waitForModelStage(agent,config,sessionId){
  const stage=registry.handles.get(agent),signal=stage?.scope.controller.signal
  let listener
  try{
    if(signal?.aborted)throw stoppedError()
    await withTimeout(()=>Promise.race([
      agent.whenIdle(),
      new Promise((_resolve,reject)=>{
        listener=()=>reject(stoppedError())
        signal?.addEventListener('abort',listener,{once:true})
        if(signal?.aborted)listener()
      }),
    ]),timeoutMs(config),sessionId)
    if(signal?.aborted)throw stoppedError()
  }finally{if(listener)signal?.removeEventListener('abort',listener)}
}

export async function createModelStage(ctx,config,workspace,sessionId,{interactive=false}={}){
  const scope=scopeFor(ctx)
  if(scope.controller.signal.aborted)throw stoppedError()
  // A card waiting for a human must not hold the automatic processing lane.
  const release=interactive?()=>{}:await acquire(config.vaultPath,scope.controller.signal)
  if(scope.controller.signal.aborted){release();throw stoppedError()}
  const stage={config,sessionId,scope,release,agent:null,finished:null}
  scope.stages.add(stage)
  let agent,abandoned=false,attachAbandoned=false
  const creation=Promise.resolve().then(()=>ctx.agentLoop.create(sessionId,{provider:config.provider,model:config.model},{cwd:config.vaultPath}))
  // A timed-out create may still resolve later. Clean up that handle without
  // retaining the outer queue, and never attach/run the abandoned stage.
  creation.then(late=>{if(abandoned||stage.abandoned)void finishModelStage(ctx,config,sessionId,late)},()=>{})
  try{
    agent=await withTimeout(()=>untilAbort(creation,scope.controller.signal),timeoutMs(config),'create '+sessionId)
    stage.agent=agent;registry.handles.set(agent,stage)
    if(scope.controller.signal.aborted)throw stoppedError()
    const attachment=Promise.resolve().then(()=>workspace.attachSession(sessionId))
    attachment.then(()=>{if(attachAbandoned)void archiveModelSession(ctx,sessionId,config)},()=>{})
    await withTimeout(()=>untilAbort(attachment,scope.controller.signal),timeoutMs(config),'attach '+sessionId)
    if(scope.controller.signal.aborted)throw stoppedError()
    return agent
  }catch(error){
    abandoned=!agent
    attachAbandoned=!!agent
    await finishModelStage(ctx,config,sessionId,agent)
    scope.stages.delete(stage);release()
    throw error
  }
}

export async function archiveModelSession(ctx,sessionId,config){
  try{
    if(ctx?.workspaceRegistry?.archiveSession){
      await withTimeout(()=>ctx.workspaceRegistry.archiveSession(sessionId),Math.min(timeoutMs(config),5000),'archive '+sessionId)
    }
  }catch(error){console.warn('[knowledge-evolution] 内部会话归档失败 | session='+sessionId,error)}
}

export async function finishModelStage(ctx,config,sessionId,agent,disposeTool,disposeRestriction){
  // Revoke submissions first. Harness Agent.cancel synchronously aborts the
  // active turn and clears its inbox; do not wait for the stuck whenIdle again.
  try{disposeTool?.()}catch(error){console.warn('[knowledge-evolution] submit tool cleanup failed',error)}
  const stage=agent&&registry.handles.get(agent)
  if(!stage?.finished)try{agent?.cancel?.({kind:'disposed'})}catch(error){console.warn('[knowledge-evolution] model cancellation failed',error)}
  try{disposeRestriction?.()}catch(error){console.warn('[knowledge-evolution] tool restriction cleanup failed',error)}
  if(stage?.finished)return stage.finished
  const finish=async()=>{
    try{await archiveModelSession(ctx,sessionId,config)}finally{
      if(stage){stage.scope.stages.delete(stage);stage.release()}
    }
  }
  if(stage){stage.finished=finish();return stage.finished}
  return finish()
}
