require('tsx/cjs')
const {test}=require('node:test'),assert=require('node:assert/strict')
const {ModelSession,inferenceEnv}=require('../src/main/model-session.ts')
const {sparkV3,qwenV8,selectedModel,modeDefaults}=require('../src/shared/mode-models.ts')
const {groupingIntent, planTopics}=require('../src/main/work-topics.ts')
const {planWork}=require('../src/main/work-planner.ts')
const endpoint='http://127.0.0.1:11434/api/chat'
function fake() {
  const status={start:0,stop:0,loads:0,peak:0,live:0,private:[],ram:4500,commit:7740,vram:6800,external:[],partial:false}
  const io={
    room:()=>({ram:status.ram,commit:status.commit}),gpuFree:async()=>status.vram,
    startWorker:async()=>{
      let done
      const closed=new Promise(resolve=>done=resolve)
      status.peak=Math.max(++status.live,status.peak)
      status.start++
      status.onStart?.()
      return {origin:'http://127.0.0.1:34567',closed,stop:()=>{
        status.stop++;setTimeout(()=>{status.live--;status.private=[];done()},5)
      }}
    },
    send:async(url,options)=>{
      if(url.endsWith('/ps'))return Response.json({models:url.includes(':11434')?status.external:status.private})
      if(url.endsWith('/version'))return Response.json({version:'1'})
      if(url.endsWith('/tags'))return Response.json({models:[{name:sparkV3},{name:qwenV8}]})
      const body=JSON.parse(options.body)
      if(url.endsWith('/generate') && !body.prompt) {
        status.loads++
        status.onLoad?.()
        status.private=[{name:body.model,size:2000,size_vram:status.partial?500:2000}]
        return Response.json({done:true})
      }
      if(status.abort)status.abort.abort(Error('取消请求'))
      status.last=body
      if(status.reply)return status.reply(body)
      return Response.json({model:body.model})
    }
  }
  const session=new ModelSession(io)
  return {session,status,send:(model,signal)=>session.request(endpoint,{method:'POST',body:JSON.stringify({model,messages:[]}),signal})}
}
test('cold start is lazy and different model requests never overlap',async()=>{
  const {session,status,send}=fake()
  assert.equal(status.start,0)
  const replies=await Promise.all([send(sparkV3),send(sparkV3),send(qwenV8)])
  assert.deepEqual(await Promise.all(replies.map(async r=>(await r.json()).model)),[sparkV3,sparkV3,qwenV8])
  assert.deepEqual([status.start,status.peak,status.stop],[2,1,1])
  assert.equal(status.last.think,false)
  assert.equal(status.last.options.num_thread,1)
  await session.release();assert.equal(status.live,0)
})
test('never unload an external model, use partial CPU or load with little memory',async()=>{
  const {status,send}=fake()
  status.external=[{name:'someone-else'}]
  await assert.rejects(send(qwenV8),/驻留/)
  status.external=[];status.commit=1024
  await assert.rejects(send(qwenV8),/内存/)
  status.commit=9000;status.vram=500
  await assert.rejects(send(sparkV3),/显存/)
  assert.equal(status.start,0)
  status.vram=6800;status.partial=true
  await assert.rejects(send(sparkV3),/独立显卡/)
  assert.equal(status.stop,1);assert.equal(status.last,undefined)
})
test('cancel discards response and releases the model before a retry',async()=>{
  const {session,status,send}=fake()
  status.abort=new AbortController()
  await assert.rejects(send(qwenV8,status.abort.signal),/取消请求/)
  assert.equal(status.live,0)
  status.abort=undefined
  await send(sparkV3)
  await session.release()
  assert.equal(status.peak,1)
})
test('cancelling a waiting turn is immediate and does not interrupt the active model',async()=>{
  const {session,status,send}=fake()
  let ready,finish
  const started=new Promise(resolve=>{ready=resolve})
  status.reply=()=>new Promise(resolve=>{finish=resolve;ready()})
  const active=send(sparkV3)
  await started
  const controller=new AbortController()
  let rejected
  const waiting=send(qwenV8,controller.signal).catch(error=>{rejected=error})
  const retry=send(sparkV3)
  controller.abort(Error('撤销排队'))
  await new Promise(resolve=>setImmediate(resolve))
  const early=rejected?.message
  status.reply=undefined
  finish(Response.json({done:true}))
  try {
    assert.equal((await (await active).json()).done,true)
    await waiting
    assert.equal((await (await retry).json()).model,sparkV3)
    assert.match(early,/撤销排队/)
    assert.deepEqual([status.start,status.stop,status.loads,status.peak],[1,0,1,1])
  } finally {await session.release()}
})
test('cold loading rechecks the GPU, memory and external service after startup',async()=>{
  for(const [field,value,reason] of [['vram',512,/显存/],['commit',4800,/内存/],['ram',2200,/内存/],
      ['external',[{name:'busy'}],/驻留/]]) {
    const {status,send}=fake()
    status.onStart=()=>{status[field]=value}
    await assert.rejects(send(qwenV8),reason)
    assert.deepEqual([status.start,status.loads,status.stop,status.live],[1,0,1,0])
    if(field==='external')assert.deepEqual(status.external,value)
  }
})
test('resource changes during weight loading stop inference before any prompt is sent',async()=>{
  for(const [field,value,reason] of [['external',[{name:'other-session'}],/驻留/],['commit',1200,/内存/]]) {
    const {status,send}=fake()
    status.onLoad=()=>{status[field]=value}
    await assert.rejects(send(sparkV3),reason)
    assert.equal(status.last,undefined)
    assert.deepEqual([status.loads,status.stop,status.live],[1,1,0])
    if(field==='external')assert.deepEqual(status.external,[{name:'other-session'}])
  }
})
test('a warm request checks memory without waiting for the next monitor tick',async()=>{
  const {session,status,send}=fake()
  await send(sparkV3)
  status.last=undefined
  status.commit=1300
  await assert.rejects(send(sparkV3),/内存/)
  assert.equal(status.last,undefined)
  assert.equal(status.stop,1)
  assert.equal(status.live,0)
  await session.release()
})
test('shutdown cancels the active stream and pending queue and stops its worker once',async()=>{
  const {session,status,send}=fake()
  let ready
  const started=new Promise(resolve=>{ready=resolve})
  status.reply=()=>{ready();return new Response(new ReadableStream())}
  const active=send(sparkV3)
  await started
  const queued=send(qwenV8)
  const stopped=Promise.all([assert.rejects(active,/退出/),assert.rejects(queued,/退出/)])
  session.shutdown()
  session.shutdown()
  await stopped
  await session.release()
  await assert.rejects(send(qwenV8),/退出/)
  assert.deepEqual([status.start,status.stop,status.peak,status.live],[1,1,1,0])
})
test('fragmented UTF-8 responses stay intact and oversized declared replies stop early',async()=>{
  const {session,status,send}=fake()
  const value={message:'工具输出📁'.repeat(750)}
  const raw=new TextEncoder().encode(JSON.stringify(value))
  status.reply=()=>new Response(new ReadableStream({start(stream){
    for(let i=0;i<raw.length;i+=3)stream.enqueue(raw.subarray(i,i+3))
    stream.close()
  }}))
  assert.deepEqual(await (await send(sparkV3)).json(),value)
  status.reply=()=>new Response('{}',{headers:{'Content-Length':String(2*1024*1024+1)}})
  await assert.rejects(send(sparkV3),/过大/)
  assert.equal(status.live,0)
  await session.release()
})
test('a fast switch waits for Windows to reclaim memory without lowering the startup floor',async()=>{
  const {session,status,send}=fake()
  await send(sparkV3)
  await session.release()
  status.commit=5680
  const pending=send(qwenV8)
  await new Promise(resolve=>setTimeout(resolve,80))
  assert.equal(status.start,1)
  status.commit=6150
  await pending
  assert.equal(status.start,2)
  assert.equal(status.peak,1)
  await session.release()
})
test('isolated Ollama has one slot and manual selection is per mode',()=>{
  const env=inferenceEnv({LLAMA_ARG_CTX_CHECKPOINTS:'31',LLAMA_ARG_HOST:'0.0.0.0'},3421,'D:/models')
  assert.equal(env.OLLAMA_MAX_LOADED_MODELS,'1')
  assert.equal(env.OLLAMA_NUM_PARALLEL,'1');assert.equal(env.LLAMA_ARG_HOST,undefined)
  assert.equal(env.LLAMA_ARG_CTX_CHECKPOINTS,'0')
  assert.equal(selectedModel('code',[qwenV8,sparkV3],sparkV3,qwenV8),sparkV3)
  assert.equal(selectedModel('work',[sparkV3,qwenV8],qwenV8,sparkV3),qwenV8)
  assert.equal(selectedModel('work',[qwenV8,'old'],null,null),'old')
  assert.equal(selectedModel('work',[qwenV8,'old',sparkV3],null,'old'),'old')
  assert.equal(selectedModel('work',[qwenV8],null,null),'')
  assert.equal(selectedModel('code',[qwenV8,sparkV3],null,qwenV8),sparkV3)
  assert.equal(selectedModel('work',['another'],'missing',null),'another')
  assert.equal(selectedModel('work',[],null,null),'')
  for(const mode of ['code','work']) if(modeDefaults[mode])assert.equal(selectedModel(mode,['old',sparkV3,qwenV8],null,'old'),modeDefaults[mode])
})
test('count recognition covers user-named and autonomous folders without enabling read-only writes',async()=>{
  assert.deepEqual(groupingIntent('按项目分为三组，请你来起名'),{auto:true,count:3})
  assert.deepEqual(groupingIntent('分两个目录，目录名称由你决定'),{auto:true,count:2})
  assert.equal(groupingIntent('按文件类型分三类').auto,false)
  const inv={files:[{id:1,name:'a.txt',relative:'a.txt'}]}
  await assert.rejects(planWork('','把它们分成两组，自行命名',inv,new AbortController().signal,[],true),/需要模型/)
})
test('topic decisions must cover every concrete path and use only permitted folders',async t=>{
  const files=[{id:1,name:'记录.txt',relative:'甲/记录.txt'},{id:2,name:'记录.txt',relative:'乙/记录.txt'}]
  const {sourcePath}=require('../src/main/work-files.ts')
  const [a,b]=files.map(sourcePath)
  assert.notEqual(a,b)
  const reply=x=>Response.json({message:{content:JSON.stringify(x)}})
  let value={[a]:'收件',[b]:''}
  t.mock.method(global,'fetch',async()=>reply(value))
  const plan=()=>planTopics(endpoint,qwenV8,'整理',files,new AbortController().signal,[],undefined,['收件','待办'])
  assert.deepEqual(await plan(),[{file:files[0],folder:'收件'}])
  value={[a]:'收件'};await assert.rejects(plan(),/清单/)
  value={[a]:'收件',[b]:'../其他'};await assert.rejects(plan(),/目标/)
})
test('manual overrides release the isolated model and respect an occupied public service',async()=>{
  const {status,send}=fake()
  await send(sparkV3)
  await send('custom')
  assert.equal(status.live,0)
  assert.equal(status.last.keep_alive,0)
  assert.equal(status.last.options.num_thread,1)
  status.external=[{name:'another'}]
  await assert.rejects(send('custom'),/驻留/)
  status.external=[{name:'custom'}]
  await send('custom')
  assert.equal(status.last.keep_alive,undefined)
})
test('memory guard shuts down only the owned worker and rejects stale replies',async()=>{
  const {session,status,send}=fake()
  await send(sparkV3)
  status.ram=900
  await new Promise(resolve=>setTimeout(resolve,450))
  assert.equal(status.live,0)
  await assert.rejects(send(sparkV3),/内存/)
  await session.release()
})
test('idle expiry returns the only model slot and a later request cold-starts again',async t=>{
  const {session,status,send}=fake()
  const schedule=global.setTimeout
  let expire
  t.mock.method(global,'setTimeout',(fn,ms,...args)=>{
    if(ms!==30000)return schedule(fn,ms,...args)
    expire=fn
    return schedule(fn,ms,...args)
  })
  await send(sparkV3)
  assert.equal(status.live,1)
  expire()
  await new Promise(resolve=>schedule(resolve,40))
  assert.equal(status.live,0)
  await send(qwenV8)
  assert.equal(status.peak,1)
  await session.release()
})


test('Work rejects empty, excluded and oversized scopes before probing the model service',async t=>{
  let probes=0
  t.mock.method(global,'fetch',async()=>{probes++;return Response.json({models:[{name:qwenV8}]})})
  const files=Array.from({length:36},(_,i)=>({id:i+1,relative:'待办/草稿'+i+'.md',name:'草稿'+i+'.md'}))
  const run=prompt=>planWork(qwenV8,prompt,{files},new AbortController().signal)
  assert.deepEqual((await run('把「其他」目录下已确认的材料移入「收件」')).moves,[])
  assert.deepEqual((await run('按项目分两组，名称由你定。草稿别动。')).moves,[])
  await assert.rejects(run('按项目分两组，名称由你定。'),/32 个文件/)
  assert.equal(probes,0)
})
test('Qwen only sees the scoped candidates and has to decide on each one',async t=>{
  const paths=['在办/北区/交接确认.wav','在办/北区/二期/录音.mp3','在办/北区/文字.txt','在办/南区/录音.mp3',
    ...Array.from({length:40},(_,i)=>`别处/${i}.wav`)]
  const files=paths.map((relative,id)=>({id:id+1,name:relative.split('/').at(-1),relative}))
  const answers={[paths[0]]:'选中',[paths[1]]:'保留'}
  let calls=0
  t.mock.method(global,'fetch',async (url,opts)=>{
    if(String(url).endsWith('/api/tags'))return Response.json({models:[{name:qwenV8}]})
    const body=JSON.parse(opts.body)
    calls++
    assert.deepEqual(body.format.required,paths.slice(0,2))
    assert.deepEqual(JSON.parse(body.messages.at(-1).content).候选来源,paths.slice(0,2))
    return Response.json({message:{content:JSON.stringify(answers)}})
  })
  const run=dir=>planWork(qwenV8,`把「${dir}」目录下已确认的音频移入「资料」`,{files},new AbortController().signal)
  assert.deepEqual((await run('在办/北区')).moves,[{file:files[0],folder:'资料'}])
  assert.deepEqual((await run('在办/东区')).moves,[])
  for(const request of ['把无此文件夹下已确认的音频移入「资料」','把在办/北区目录下和在办/南区目录下已确认的音频移入「资料」']){
    assert.deepEqual((await planWork(qwenV8,request,{files},new AbortController().signal)).moves,[])
  }
  assert.equal(calls,1)
  answers[paths[0]]='选中并删除'
  await assert.rejects(run('在办/北区'),/筛选结果/)
  delete answers[paths[0]]
  await assert.rejects(run('在办/北区'),/清单/)
})
test('local exclusions stay out of naming and assignment, global holds and read-only stay read-only',async t=>{
  const files=['红茶.md','松饼.csv','空白表.xlsx'].map((name,i)=>({id:i+1,name}))
  const prompt='按项目归为两类，组名你来取。'
  let calls=0
  t.mock.method(global,'fetch',async (url,opts)=>{
    if(String(url).endsWith('/api/tags'))return Response.json({models:[{name:qwenV8}]})
    const body=JSON.parse(opts.body)
    if(!body.format?.required)return Response.json({message:{content:JSON.stringify({action:'reply',message:'只查看'})}})
    calls++
    const facts=JSON.parse(body.messages.at(-1).content)
    if (facts.文件名) assert.deepEqual(facts.文件名,['红茶','松饼'])
    else assert.deepEqual(facts.清单,['红茶.md','松饼.csv'])
    const value=body.format.properties.topics ? {topics:['茶饮','点心']} : {'红茶.md':'茶饮','松饼.csv':'点心'}
    return Response.json({message:{content:JSON.stringify(value)}})
  })
  const run=(text,view=false)=>planWork(qwenV8,prompt+text,{files},new AbortController().signal,[],view)
  const preview=await run('空白表别动。')
  assert.deepEqual(preview.moves.map(m=>m.file.id),[1,2])
  assert.match(preview.answer,/留在原处.*空白表.xlsx/)
  assert.deepEqual((await run('不要动空白表。')).moves.map(m=>m.file.id),[1,2])
  assert.deepEqual((await run('文件都别动。')).moves,[])
  assert.deepEqual((await run('先别动任何文件。')).moves,[])
  assert.deepEqual((await run('空白表别动。暂时不要动文件。')).moves,[])
  assert.deepEqual((await run('空白表别动。',true)).moves,[])
  assert.equal(calls,4)
})
test('autonomous folders cannot bypass collision, count, name or cancellation checks',async t=>{
  const files=['A/报告.pdf','B/报告.md'].map((relative,i)=>({id:i+1,name:relative.split('/')[1],relative}))
  const controller=new AbortController()
  let topics=['业务','业务'],cancel=false,calls=0
  t.mock.method(global,'fetch',async (url,opts)=>{
    calls++
    const body=JSON.parse(opts.body)
    if(cancel)controller.abort(Error('已撤回'))
    if(body.format.properties.topics)return Response.json({message:{content:JSON.stringify({topics})}})
    assert.deepEqual(body.format.required,files.map(f=>f.relative))
    return Response.json({message:{content:JSON.stringify({'A/报告.pdf':'进货','B/报告.md':'出货'})}})
  })
  const run=(count=2)=>planTopics(endpoint,qwenV8,'按业务分组',files,controller.signal,[],count)
  assert.deepEqual(await run(0),[])
  assert.deepEqual(await run(3),[])
  assert.equal(calls,0)
  await assert.rejects(run(),/重复/)
  topics=['进货'];await assert.rejects(run(),/目录/)
  topics=['进货','../其他'];await assert.rejects(run(),/目录/)
  topics=['进货','出货'];assert.deepEqual((await run()).map(m=>m.folder),topics)
  cancel=true
  const before=calls
  await assert.rejects(run(),/撤回/)
  assert.equal(calls,before+1)
})

test('The model slot stays reserved until the entire manual response arrives', async ()=>{
  const {session,status,send}=fake()
  let stream
  const response=new ReadableStream({start(controller){stream=controller}})
  status.reply=()=>new Response(response)
  const manual=send('manual')
  await new Promise(resolve=>setImmediate(resolve))
  status.reply=undefined
  const next=send(qwenV8)
  await new Promise(resolve=>setTimeout(resolve,20))
  const starts=status.start
  stream.enqueue(new TextEncoder().encode('{"done":true}'))
  stream.close()
  assert.equal((await (await manual).json()).done,true)
  await next
  await session.release()
  assert.equal(starts,0)
})

test('A partial stream, oversized reply or late external load is rejected and releases the slot',async()=>{
  const {session,status,send}=fake()
  status.reply=()=>new Response(new ReadableStream({start(stream){stream.error(Error('断线'))}}))
  await assert.rejects(send(sparkV3),/断线/)
  assert.equal(status.live,0)
  status.reply=()=>new Response('x'.repeat(2*1024*1024+1))
  await assert.rejects(send(qwenV8),/过大/)
  assert.equal(status.live,0)
  status.reply=()=>{
    status.external=[{name:'external'}]
    return Response.json({done:true})
  }
  await assert.rejects(send(qwenV8),/驻留/)
  assert.equal(status.live,0)
  assert.equal(status.external.length,1)
  status.reply=undefined
  status.external=[]
  await send(sparkV3)
  await session.release()
  assert.equal(status.peak,1)
})

test('Task cancellation holds the slot through cleanup and expired timers cannot abort retries',async()=>{
  const {AgentTasks}=require('../src/main/agent-tasks.ts')
  const tasks=new AgentTasks()
  let finish
  const run=tasks.run(()=>new Promise(resolve=>{finish=resolve}),1000)
  tasks.cancelGeneration()
  await assert.rejects(tasks.run(async()=>true),/等待/)
  finish('stale')
  await assert.rejects(run,/已取消/)
  await assert.rejects(tasks.run(async signal=>{
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
  },10),/已停止/)
  assert.equal(await tasks.run(async()=>true),true)
})

test('A uniform selection with exclusions is cross-checked against real inventory IDs',async t=>{
  const files=[{id:6,name:'核验完成.txt'},{id:19,name:'材料待查.md'}]
  const run=()=>planTopics(endpoint,qwenV8,'只移交已经核验的，别选状态不明的',files,new AbortController().signal,[],undefined,['交接'])
  let keep=[19]
  t.mock.method(global,'fetch',async (_url,opts)=>{
    const schema=JSON.parse(opts.body).format.properties
    if(schema.keep)assert.deepEqual(schema.keep.items.enum,[6,19])
    const result=schema.keep?{keep}:{'核验完成.txt':'选中','材料待查.md':'选中'}
    return Response.json({message:{content:JSON.stringify(result)}})
  })
  assert.deepEqual(await run(),[{file:files[0],folder:'交接'}])
  for(keep of [[19,19],[1],['6'],null])await assert.rejects(run(),/编号无效/)
})
