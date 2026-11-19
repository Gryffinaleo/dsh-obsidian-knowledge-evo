// One active run per key; changes received during a run are never discarded.
export function createTaskQueue({run,onError=()=>{},delayMs=1500,retryMs=2000,maxRetries=3,concurrency=1}) {
  const tasks=new Map()
  const ready=new Map()
  let running=0
  let stopped=false
  function drain(){
    while(!stopped&&running<concurrency&&ready.size){
      const [key,item]=ready.entries().next().value
      ready.delete(key)
      void execute(key,item)
    }
  }
  function arm(key,item,delay){
    clearTimeout(item.timer)
    ready.delete(key)
    item.timer=setTimeout(()=>{item.timer=null;ready.set(key,item);drain()},delay)
  }
  async function execute(key,item){
    if(stopped||item.running)return
    item.running=true
    running++
    item.pending=false
    let failed=false
    try{await run(key)}catch(error){failed=true;onError(error,key)}finally{
      item.running=false
      running--
      if(stopped){tasks.delete(key);return}
      if(item.pending){item.failures=0;arm(key,item,delayMs)}
      else if(failed && item.failures++<maxRetries)arm(key,item,retryMs*2**(item.failures-1))
      else tasks.delete(key)
      drain()
    }
  }
  return {
    schedule(key,delay=delayMs){
      if(stopped)return
      let item=tasks.get(key)
      if(!item){item={running:false,pending:false,failures:0,timer:null};tasks.set(key,item)}
      if(item.running){item.pending=true;return}
      arm(key,item,delay)
    },
    stop(){stopped=true;for(const item of tasks.values())clearTimeout(item.timer);tasks.clear();ready.clear()},
    isStopped:()=>stopped,
    isIdle:()=>tasks.size===0,
  }
}
