import { resolve } from 'node:path'

const locks=globalThis[Symbol.for('knowledge-evolution.governance-locks.v1')]??=new Map()
export async function withGovernanceLock(paths,work){
  const path=resolve(paths.CONFLICTS)
  const key=process.platform==='win32'?path.toLowerCase():path
  const previous=locks.get(key)||Promise.resolve()
  const next=previous.catch(()=>{}).then(work)
  locks.set(key,next)
  try{return await next}finally{if(locks.get(key)===next)locks.delete(key)}
}
