import { discoverVault, ensureWorkspace, loadConfig } from './config.js'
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
import { registerUiRoutes } from './library/ui.js'

export const name = 'dsh-obsidian-knowledge-evo'
export const inject = ['agentLoop','workspaceRegistry','tools']
export { Config } from './library/settings.js'
const BUILD='2.2.21-desktop'

/**
 * 插件入口。
 *
 * 分成两段装配，因为它们的前置条件不同：
 *  - **文献子系统**（索引/检索/镜像）只依赖 Zotero 数据目录与库目录，先装，装完就可用；
 *  - **知识进化治理** 需要 `workspace.attachSession`，因此必须有一个已注册的 DSH 工作区。
 *    首次使用会自动补注册；注册失败只警告，不连坐文献子系统（否则整行插件看起来像没加载）。
 */
export async function apply(ctx,platformConfig){
  let vaultPath
  try{
    vaultPath=discoverVault(ctx,{vaultPath:platformConfig?.vaultPath})
  }catch(error){
    console.error('[obsidian-knowledge-evo] 工作知识库发现失败',error)
    return
  }
  let config
  try{config=loadConfig(vaultPath)}catch(error){console.error('[obsidian-knowledge-evo] 配置加载失败',error);return}
  const paths=pathsFor(config)
  ensureRuntimeDirectories(paths)
  console.log(`[obsidian-knowledge-evo] plugin loaded | build=${BUILD} | vault=${vaultPath}`)
  startModelStages(ctx)
  let sweep,stopWatcher,stopHealth,stopGovernance,stopGovernanceInteraction,stopLibraryWatcher,disposeLibraryTools,disposeLibraryUi,disposed=false
  const cleanup=()=>{
    if(disposed)return
    disposed=true
    try{stopWatcher?.()}catch{}
    try{sweep?.stop?.()}catch{}
    try{stopHealth?.()}catch{}
    try{stopGovernance?.()}catch{}
    try{stopGovernanceInteraction?.()}catch{}
    try{stopLibraryWatcher?.()}catch{}
    try{disposeLibraryUi?.()}catch{}
    try{disposeLibraryTools?.()}catch{}
    stopModelStages(ctx)
  }
  // Filesystem watchers and timers are external effects. Cordis does not
  // dispose them merely because apply() returns a cleanup function.
  ctx.effect(()=>cleanup)

  // —— 文献子系统（不依赖工作区）——
  try{
    const librarySettings=resolveLibrarySettings(platformConfig,{vaultPath})
    const controller=createLibraryController({ctx,settings:librarySettings,platformConfig,vaultPath,libraryDir:paths.LIBRARY,logger:ctx.logger??console})
    disposeLibraryTools=registerLibrary(controller,ctx)
    const watcher=startLibraryWatcher(controller,ctx)
    stopLibraryWatcher=()=>watcher.stop()
    // 界面接口：connection 服务缺失时 registerUiRoutes 自己跳过，不影响文献功能。
    disposeLibraryUi=registerUiRoutes(controller,ctx)
    console.log('[obsidian-knowledge-evo] 文献库就绪 | zotero='+(librarySettings.zoteroDataDir||'未发现')+' | 向量目录='+controller.baseDir+' | 触发='+(watcher.disabled?'未启动（Zotero 数据目录不可用）':'文件事件')+(librarySettings.autoSyncOnStart?'+启动补跑':''))
  }catch(error){
    console.error('[obsidian-knowledge-evo] 文献子系统初始化失败',error)
  }

  // —— 知识进化治理（需要一个已注册的工作区）——
  const workspace=await ensureWorkspace(ctx,vaultPath)
  if(!workspace){
    console.warn(`[obsidian-knowledge-evo] 知识进化治理未启用：${vaultPath} 不是已注册的 DSH 工作区。`
      + '在左侧“工作区”添加该目录后重启即可；文献索引与检索不受影响。')
    return cleanup
  }
  let governance
  try{
    governance=loadGovernance(paths)
  }catch(error){
    console.error('[obsidian-knowledge-evo] Skill 加载失败，知识进化治理未启用',error)
    return cleanup
  }
  recoverTransactions(config,paths)
  const currentGovernance=()=>loadGovernance(paths)
  sweep=startFinalSweepScheduler(ctx,config,paths,currentGovernance,workspace)
  stopWatcher=startWatcher(ctx,config,paths,governance,workspace,(projectName)=>sweep.schedule(projectName))
  stopHealth=startHealthScheduler(ctx,config,paths,()=>currentGovernance().health,workspace)
  stopGovernance=startGovernanceWatcher(ctx,config,paths,currentGovernance,workspace)
  stopGovernanceInteraction=startGovernanceInteraction(ctx,config,paths,workspace,currentGovernance)
  return cleanup
}
