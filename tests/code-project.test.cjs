require('tsx/cjs')
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),Module=require('node:module')
const {replaceProjectLines}=require('../src/main/code-project.ts')
const {planProject}=require('../src/main/code-project.ts')
const {WorkFiles}=require('../src/main/work-files.ts')

test('Spark discovery accepts only numeric references to the authorized file list',async t=>{
  const dir=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'anvil-project-ids-')))
  t.after(()=>fs.rm(dir,{recursive:true,force:true}))
  const root=path.join(dir,'app')
  await fs.mkdir(root)
  await fs.writeFile(path.join(root,'sample.js'),'exports.value = 1\n')
  const work=new WorkFiles(path.join(dir,'storage'))
  const {identity}=await work.select(root)
  const model='SparkLLM/Spark-X2.6-4B:latest'
  let read
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(url.endsWith('/tags')) return Response.json({models:[{name:model}]})
    const req=JSON.parse(init.body)
    assert.equal(req.think,false)
    assert.deepEqual(JSON.parse(req.messages[1].content).files,[[1,'sample.js']])
    assert.equal(req.format.properties.read.maxItems,1)
    return Response.json({message:{content:JSON.stringify({read})}})
  })
  for(read of [[0],[2],['1'],['../private.js'],[],[1,1]]) {
    await assert.rejects(planProject(work,root,identity,model,'更新当前值',new AbortController().signal),/清单/)
  }
  assert.equal(await fs.readFile(path.join(root,'sample.js'),'utf8'),'exports.value = 1\n')
})

test('project discovery skips binary metadata and updates import evidence after staging an edit',async t=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'anvil-project-staged-')))
  t.after(()=>fs.rm(root,{recursive:true,force:true}))
  const work=new WorkFiles(path.join(root,'private'))
  const before="const api=require('./old')\nexports.run=()=>api.value()\n"
  await fs.writeFile(path.join(root,'main.js'),before)
  for(const name of ['old.js','new.js'])await fs.writeFile(path.join(root,name),'exports.value=()=>1\n')
  const binary=path.join(root,'preview.bin')
  await fs.writeFile(binary,'asset')
  const {identity}=await work.select(root)
  const lstat=fs.lstat
  let probed=0,changed=false
  t.mock.method(fs,'lstat',async(file,...args)=>{
    if(file===binary)probed++
    return lstat(file,...args)
  })
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(url.endsWith('/tags'))return Response.json({models:[{name:'fixture'}]})
    const req=JSON.parse(init.body),data=JSON.parse(req.messages[1].content)
    let reply
    if(data.sources){
      assert.deepEqual(data.imports.map(link=>link.to),['old.js'])
      reply={read:[],steps:[{file:'main.js',instruction:'update import'},{file:'new.js',instruction:'update value'}]}
    }else if(data.files){
      assert.deepEqual([...data.files].sort(),['main.js','new.js','old.js'])
      reply={read:data.files}
    }else if(data.step.file==='main.js'){
      reply={changes:[{from:1,to:1,lines:["const api=require('./new')"]}]}
    }else{
      assert.deepEqual(data.imports.map(link=>[link.from,link.to]),[['main.js','new.js']])
      assert.equal(data.related['main.js'],before.replace('./old','./new'))
      changed=true
      reply={changes:[{from:1,to:1,lines:['exports.value=()=>2']}]}
    }
    return Response.json({message:{content:JSON.stringify(reply)}})
  })
  const result=await planProject(work,root,identity,'fixture','调整引用和参数',new AbortController().signal)
  assert.equal(changed,true)
  assert.equal(probed,0)
  assert.deepEqual(result.edits.map(e=>e.relative),['main.js','new.js'])
  assert.equal(result.versions.get('main.js'),before)
  assert.equal(await fs.readFile(path.join(root,'main.js'),'utf8'),before)
})

test('A project can inspect an unread dependency, recover a damaged export and retry invalid spans',async t=>{
  const dir=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'anvil-project-graph-')))
  t.after(()=>fs.rm(dir,{recursive:true,force:true}))
  const root=path.join(dir,'app')
  await fs.mkdir(root)
  await fs.writeFile(path.join(root,'library.js'),'exports.rate=()=>1\n')
  const caller="const lib=require('./library')\r\nexports.total=()=>1\r\n"
  await fs.writeFile(path.join(root,'caller.js'),caller)
  const work=new WorkFiles(path.join(dir,'storage'))
  const {identity}=await work.select(root)
  const replies=[
    {read:['caller.js']},{read:['library.js']},
    {read:[],steps:[{file:'library.js',instruction:'update rate'},{file:'caller.js',instruction:'use library'}]},
    {changes:[{from:1,to:1,lines:['// removed']} ]},{source:'exports.rate=()=>2\n'},
    {changes:[{from:9,to:9,lines:['bad']} ]},{replace:{'2':'exports.total=()=>lib.rate()'}}
  ]
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(url.endsWith('/tags'))return Response.json({models:[{name:'fixture'}]})
    const req=JSON.parse(init.body),data=JSON.parse(req.messages[1].content)
    if(data.unread)assert.deepEqual(data.unread,['library.js'])
    if(req.format.properties.replace)assert.match(data.feedback,/行号/)
    return Response.json({message:{content:JSON.stringify(replies.shift())}})
  })
  const result=await planProject(work,root,identity,'fixture','采用统一费率',new AbortController().signal)
  assert.deepEqual(result.edits.map(e=>e.relative),['library.js','caller.js'])
  assert.equal(result.edits[1].after,caller.replace('()=>1','()=>lib.rate()'))
  assert.equal(await fs.readFile(path.join(root,'caller.js'),'utf8'),caller)
  assert.equal(replies.length,0)
})

test('Generic planning can read archived code but rejects a proposed edit when history must be preserved',async t=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'anvil-project-history-')))
  t.after(()=>fs.rm(root,{recursive:true,force:true}))
  await fs.mkdir(path.join(root,'archive'))
  for(const name of ['live.js','archive/old.js'])await fs.writeFile(path.join(root,name),'exports.get = () => 1\n')
  const work=new WorkFiles(path.join(root,'private'))
  const {identity}=await work.select(root)
  let plans=0
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(url.endsWith('/tags'))return Response.json({models:[{name:'fixture'}]})
    const schema=JSON.parse(init.body).format.properties
    let reply
    if(schema.steps){
      assert.deepEqual(schema.steps.items.properties.file.enum,['live.js'])
      reply={read:[],steps:[{file:++plans===1?'archive/old.js':'live.js',instruction:'修改现行规则'}]}
    }else if(schema.read)reply={read:['archive/old.js','live.js']}
    else reply={changes:[{from:1,to:1,lines:['exports.get = () => 2']}]}
    return Response.json({message:{content:JSON.stringify(reply)}})
  })
  const plan=await planProject(work,root,identity,'fixture','修改现行规则为 2，历史快照原样保留',new AbortController().signal)
  assert.equal(plans,2)
  assert.deepEqual(plan.edits.map(e=>e.relative),['live.js'])
})

test('Project line edits preserve untouched endings and reject overlapping or invalid spans',()=>{
  const old='one\r\ntwo\nthree'
  assert.equal(replaceProjectLines(old,[{from:1,to:1,lines:['A','B']},{from:3,to:3,lines:['C']}]),'A\r\nB\r\ntwo\nC')
  for(const changes of [[{from:0,to:1,lines:[]}],[{from:2,to:4,lines:['x']}],[{from:1,to:2,lines:[]},{from:2,to:2,lines:['x']}]]){
    assert.throws(()=>replaceProjectLines(old,changes))
  }
})

test('A truncated patch is discarded and retried against the original numbered source',async t=>{
  const dir=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'anvil-project-retry-')))
  t.after(()=>fs.rm(dir,{recursive:true,force:true}))
  const original='exports.id=()=>1\n'
  await fs.writeFile(path.join(dir,'one.js'),original)
  const work=new WorkFiles(path.join(dir,'private'))
  const {identity}=await work.select(dir)
  let calls=0
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(url.endsWith('/tags'))return Response.json({models:[{name:'fixture'}]})
    const req=JSON.parse(init.body)
    if(++calls===3)return Response.json({done_reason:'length',message:{content:'{"changes":['}})
    const value=calls===1?{read:['one.js']}:calls===2?{read:[],steps:[{file:'one.js',instruction:'adjust'}]}:{replace:{'1':'exports.id=()=>2'}}
    if(calls===4)assert.deepEqual(JSON.parse(req.messages[1].content).current,[[1,'exports.id=()=>1']])
    return Response.json({message:{content:JSON.stringify(value)}})
  })
  const plan=await planProject(work,dir,identity,'fixture','adjust',new AbortController().signal)
  assert.equal(plan.edits[0].after,'exports.id=()=>2\n')
  assert.equal(await fs.readFile(plan.edits[0].file,'utf8'),original)
})

test('Project IPC binds choices to inventory, review versions and one-use confirmations',async t=>{
  const base=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'anvil-code-project-')))
  t.after(()=>fs.rm(base,{recursive:true,force:true}))
  const root=path.join(base,'project')
  await fs.mkdir(path.join(root,'node_modules'),{recursive:true})
  await fs.writeFile(path.join(root,'node_modules','ignored.js'),'ignored\n')
  for(const p of ['x.js','y.js'])await fs.writeFile(path.join(root,p),'old\n')
  const handlers=new Map(),load=Module._load
  Module._load=function(name,...args){
    return name!=='electron'?load.call(this,name,...args):{app:{getAppPath:()=>__dirname,getPath:k=>path.join(base,'private',k)},
      ipcMain:{handle:(k,h)=>handlers.set(k,h)},dialog:{showOpenDialog:async()=>({filePaths:[root]})}}
  }
  try{require('../src/main/chat-host.ts').registerChat(()=>null)}finally{Module._load=load}
  const invoke=(name,...args)=>handlers.get(name)(null,...args)
  let queue=[]
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(url.endsWith('/tags'))return Response.json({models:[{name:'fixture'}]})
    const [field,response]=queue.shift()
    const data=JSON.parse(JSON.parse(init.body).messages[1].content)
    if(data.files)assert.deepEqual(data.files,['x.js','y.js'])
    assert.ok(field in data)
    return Response.json({message:{content:JSON.stringify(response)}})
  })
  const send=()=>invoke('project:send','fixture','change application',false)
  await invoke('project:select')
  await assert.rejects(invoke('project:send','fixture','change application',true))
  queue=[['files',{read:['../other.js']}]]
  await assert.rejects(send(),/清单之外/)
  const prep=()=>[['files',{read:['x.js','y.js']}],['sources',{read:[],steps:[{file:'y.js',instruction:'adjust'}]}],
    ['current',{changes:[{from:1,to:1,lines:['new']}]}]]
  queue=prep()
  const proposal=(await send()).preview
  assert.equal(await fs.readFile(path.join(root,'y.js'),'utf8'),'old\n')
  await fs.writeFile(path.join(root,'x.js'),'external\n')
  await assert.rejects(invoke('project:apply',proposal.id),/源码已变化/)
  await invoke('chat:discard')
  queue=prep()
  const next=(await send()).preview
  await assert.rejects(invoke('project:apply',proposal.id))
  const applied=await invoke('project:apply',next.id)
  assert.equal(applied.text,'new\n')
  await assert.rejects(invoke('project:apply',next.id))
  await assert.rejects(invoke('project:undo',path.join(root,'x.js')))
  assert.equal((await invoke('project:undo',applied.undoFile)).text,'old\n')
})
