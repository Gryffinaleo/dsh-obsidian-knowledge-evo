import { discoverVault, loadConfig } from './config.js'
import { loadGovernance } from './skill.js'
import { startWatcher } from './ingest.js'
import { startHealthScheduler } from './health-check.js'
import { startFinalSweepScheduler } from './project-final-sweep.js'
import { ensureRuntimeDirectories, pathsFor } from './utils.js'
import { recoverTransactions } from './version-history.js'
import { startGovernanceWatcher } from './governance-runner.js'
import { startGovernanceInteraction } from './governance-interaction.js'
import { startModelStages, stopModelStages } from './model-stage.js'

export const name = 'dsh-obsidian-knowledge-evo'
export const inject = ['agentLoop','workspaceRegistry','tools']
const BUILD='2.0.0-desktop'

export function apply(ctx){
  let vaultPath
  try{
    vaultPath=discoverVault(ctx)
  }catch(error){
    console.error('[obsidian-knowledge-evo] 工作知识库发现失败',error)
    return
  }
  let config
  try{config=loadConfig(vaultPath)}catch(error){console.error('[obsidian-knowledge-evo] 配置加载失败',error);return}
  const paths=pathsFor(config)
  ensureRuntimeDirectories(paths)
  let governance
  try{
    governance=loadGovernance(paths)
  }catch(error){
    console.error('[obsidian-knowledge-evo] Skill 加载失败',error)
    return
  }
  const workspace=ctx.workspaceRegistry.list().find(item=>item.path===vaultPath)
  if(!workspace){
    console.error(`[obsidian-knowledge-evo] 工作区未注册: ${vaultPath}`)
    return
  }
  console.log(`[obsidian-knowledge-evo] plugin loaded | build=${BUILD} | vault=${vaultPath} | mode=write-enabled`)
  startModelStages(ctx)
  let sweep,stopWatcher,stopHealth,stopGovernance,stopGovernanceInteraction,disposed=false
  const cleanup=()=>{
    if(disposed)return
    disposed=true
    try{stopWatcher?.()}catch{}
    try{sweep?.stop?.()}catch{}
    try{stopHealth?.()}catch{}
    try{stopGovernance?.()}catch{}
    try{stopGovernanceInteraction?.()}catch{}
    stopModelStages(ctx)
  }
  // Filesystem watchers and timers are external effects. Cordis does not
  // dispose them merely because apply() returns a cleanup function.
  ctx.effect(()=>cleanup)
  recoverTransactions(config,paths)
  const currentGovernance=()=>loadGovernance(paths)
  sweep=startFinalSweepScheduler(ctx,config,paths,currentGovernance,workspace)
  stopWatcher=startWatcher(ctx,config,paths,governance,workspace,(projectName)=>sweep.schedule(projectName))
  stopHealth=startHealthScheduler(ctx,config,paths,()=>currentGovernance().health,workspace)
  stopGovernance=startGovernanceWatcher(ctx,config,paths,currentGovernance,workspace)
  stopGovernanceInteraction=startGovernanceInteraction(ctx,config,paths,workspace,currentGovernance)
  return cleanup
}
