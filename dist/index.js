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
import { createLibraryController, registerLibrary, startLibraryWatcher } from './library/controller.js'
import { resolveLibrarySettings } from './library/settings.js'

export const name = 'dsh-obsidian-knowledge-evo'
export const inject = ['agentLoop','workspaceRegistry','tools']
export { Config } from './library/settings.js'
const BUILD='2.0.0-desktop'

export function apply(ctx,platformConfig){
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
  let sweep,stopWatcher,stopHealth,stopGovernance,stopGovernanceInteraction,stopLibraryWatcher,disposeLibraryTools,disposed=false
  const cleanup=()=>{
    if(disposed)return
    disposed=true
    try{stopWatcher?.()}catch{}
    try{sweep?.stop?.()}catch{}
    try{stopHealth?.()}catch{}
    try{stopGovernance?.()}catch{}
    try{stopGovernanceInteraction?.()}catch{}
    try{stopLibraryWatcher?.()}catch{}
    try{disposeLibraryTools?.()}catch{}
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
  // 文献子系统：索引/检索/镜像。它自带文件事件监听（无周期定时器），
  // 单独兜一层 try：文献侧出问题不该把已有的知识进化治理拖下水。
  try{
    const librarySettings=resolveLibrarySettings(platformConfig,{vaultPath})
    const controller=createLibraryController({ctx,settings:librarySettings,vaultPath,libraryDir:paths.LIBRARY,logger:ctx.logger??console})
    disposeLibraryTools=registerLibrary(controller,ctx)
    const watcher=startLibraryWatcher(controller,ctx)
    stopLibraryWatcher=()=>watcher.stop()
    console.log('[obsidian-knowledge-evo] 文献库 | zotero='+(librarySettings.zoteroDataDir||'未发现')+' | 向量目录='+controller.baseDir+' | 触发='+(watcher.disabled?'未启动（Zotero 数据目录不可用）':'文件事件')+(librarySettings.autoSyncOnStart?'+启动补跑':''))
  }catch(error){
    console.error('[obsidian-knowledge-evo] 文献子系统初始化失败',error)
  }
  return cleanup
}
