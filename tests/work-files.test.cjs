require('tsx/cjs')
const {test} = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const {WorkFiles,previewChoices} = require('../src/main/work-files.ts')
const {decodeCall, modelOptions} = require('../src/main/model-protocol.ts')
const {planWork} = require('../src/main/work-planner.ts')

async function setup(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'anvil-organize-')))
  t.after(()=>fs.rm(base,{recursive:true,force:true}))
  const root = path.join(base,'incoming'), storage = path.join(base,'history')
  await fs.mkdir(root)
  const create = name => fs.writeFile(path.join(root,name),Buffer.from([0,255,17]))
  await create('A.png'); await create('B.pdf')
  const work = new WorkFiles(storage,[storage])
  const inv = await work.inventory(root)
  return {base, root, work, inv, storage, moves: inv.files.map(file => ({file, folder:'收件'}))}
}

test('scoped inventory skips unrelated file stats and enforces the limit on eligible files',async t=>{
  const {work,root}=await setup(t)
  await fs.mkdir(path.join(root,'src'))
  await fs.mkdir(path.join(root,'build'))
  for(const name of ['app.ts','src/lib.ts','src/photo.bin','build/bundle.ts'])await fs.writeFile(path.join(root,name),'x')
  const lstat=fs.lstat,seen=[]
  t.mock.method(fs,'lstat',async(file,...args)=>{
    if(path.extname(file))seen.push(path.basename(file))
    return lstat(file,...args)
  })
  const scan=maxFiles=>work.inventory(root,undefined,dir=>dir!=='build',{include:p=>p.endsWith('.ts'),maxFiles})
  const {files}=await scan(2)
  assert.deepEqual(files.map(f=>[f.id,f.relative]),[[1,'app.ts'],[2,'src/lib.ts']])
  assert.deepEqual(seen.sort(),['app.ts','lib.ts'])
  await assert.rejects(scan(1),/超过 1 个/)
  const full=await work.inventory(root)
  assert.equal(full.files.length,6)
})
test('a compact preview accepts retained objects only and rechecks stamps before writing',async t=>{
  const {work,root,inv,moves}=await setup(t)
  const m=moves[1],compact={...inv,files:[m.file]}
  await assert.rejects(work.review(compact,[{...m,file:{...m.file}}]),/编号/)
  const preview=await work.review(compact,[m])
  assert.equal(preview.rows[0].fileId,m.file.id)
  await fs.writeFile(path.join(root,m.file.name),'changed')
  await assert.rejects(work.apply(compact,preview.moves),/变化/)
  assert.deepEqual(await fs.readdir(root),['A.png','B.pdf'])
})
test('cancellation stops conflict suffix probes and preflight without creating an undo entry',async t=>{
  const {work,root,inv,moves}=await setup(t)
  const target=path.join(root,'收件')
  await fs.mkdir(target)
  for(const name of ['A.png','A (1).png'])await fs.writeFile(path.join(target,name),'existing')
  const lstat=fs.lstat,controller=new AbortController()
  let extra=0
  t.mock.method(fs,'lstat',async(file,...args)=>{
    if(file===path.join(target,'A (1).png'))controller.abort(Error('取消检查'))
    if(file===path.join(target,'A (2).png'))extra++
    return lstat(file,...args)
  })
  await assert.rejects(work.review(inv,moves,new Map([[moves[0].file.id,'rename']]),controller.signal),/取消检查/)
  assert.equal(extra,0)
  await assert.rejects(work.preflight(inv,[moves[1]],controller.signal),/取消检查/)
  assert.equal(await work.canUndo(root),false)
  assert.deepEqual(await fs.readdir(target),['A (1).png','A.png'])
})
test('atomic journal saves skip redundant unlinks on success and clean up failed renames',async t=>{
  const {work,inv,root,moves,storage}=await setup(t)
  const unlink=fs.unlink,rename=fs.rename
  let temporary=0,fail=true
  t.mock.method(fs,'unlink',async file=>{
    if(path.dirname(file)===storage)temporary++
    return unlink(file)
  })
  t.mock.method(fs,'rename',async (from,to)=>{
    if(fail && path.dirname(to)===storage){fail=false;throw Error('write failed')}
    return rename(from,to)
  })
  await assert.rejects(work.apply(inv,moves),/write failed/)
  assert.equal(temporary,1)
  assert.deepEqual(await fs.readdir(root),['A.png','B.pdf'])
  assert.equal((await fs.readdir(storage)).some(name=>name.endsWith('.tmp')),false)
  await work.apply(inv,moves)
  await work.undo(root)
  assert.equal(temporary,1)
})
test('oversized requests never produce a partial preview and in-place files cost no slots',async()=>{
  const files=Array.from({length:241},(_,i)=>{
    const name='entry-'+i+'.png'
    return {name,id:i+1,relative:i<120?'图库/'+name:name}
  })
  const run=files=>planWork('','把所有图片移入「图库」',{files},new AbortController().signal)
  const tooMany=await run(files)
  assert.deepEqual(tooMany.moves,[])
  assert.match(tooMany.answer,/120 个文件/)
  const fits=await run(files.slice(0,240))
  assert.deepEqual(fits.moves.map(m=>m.file.id),files.slice(120,240).map(f=>f.id))
})
test('Work moves binary files only after apply; undo survives restarting and preserves existing folders',async t=>{
  const {work,inv,root,moves,storage}=await setup(t)
  await fs.mkdir(path.join(root,'收件'))
  await work.preflight(inv,moves)
  assert.deepEqual(await fs.readFile(path.join(root,'A.png')),Buffer.from([0,255,17]))
  await work.apply(inv,moves)
  assert.deepEqual((await fs.readdir(root)),['收件'])
  await assert.rejects(work.apply(inv,moves))
  const other=new WorkFiles(storage)
  assert.ok(await other.canUndo(root))
  assert.equal(await other.undo(root),false)
  assert.equal((await fs.readdir(path.join(root,'收件'))).length,0)
  assert.deepEqual(await fs.readFile(path.join(root,'A.png')),Buffer.from([0,255,17]))
})

test('Work rejects traversal, device names, existing destinations, stale sources and links',async t=>{
  const {work,inv,root,base,moves,storage}=await setup(t)
  for(const folder of ['..','../other','C:\\Temp','NUL','A.','LPT1.txt','.git','x:y']) {
    await assert.rejects(work.preflight(inv,[{...moves[0],folder}]))
  }
  await fs.mkdir(storage)
  await assert.rejects(work.inventory(storage))
  const folder=path.join(root,'收件'); await fs.mkdir(folder)
  await fs.writeFile(path.join(folder,moves[0].file.name),'existing')
  await assert.rejects(work.apply(inv,moves),/同名/)
  const link=path.join(root,'alias')
  await fs.symlink(base,link,process.platform==='win32'?'junction':'dir')
  await assert.rejects(work.inventory(link),/链接/)
  await assert.rejects(work.select(link),/链接/)
  const spelling = path.join(os.tmpdir(),path.basename(base),'incoming')
  assert.equal((await work.select(spelling)).root,root)
  await assert.rejects(new WorkFiles(storage,[spelling]).select(root),/自己的工作目录/)
  await assert.rejects(work.preflight(inv,[{...moves[0],folder:'alias'}]),/链接/)
  await fs.link(path.join(root,'A.png'),path.join(root,'alias.png'))
  assert.deepEqual((await work.inventory(root)).files.map(f=>f.relative).sort(),['B.pdf','收件/A.png'].sort())
  await fs.writeFile(path.join(root,'B.pdf'),'external')
  await assert.rejects(work.preflight(inv,[moves[1]]),/变化/)
  assert.throws(()=>work.checkOpen(root,moves,[path.join(root,'A.png')]),/关闭/)
})

test('Work refuses an undo conflict before moving any files, then retries after conflict is resolved',async t=>{
  const {work,inv,root,moves}=await setup(t)
  await work.apply(inv,moves)
  await fs.writeFile(path.join(root,'A.png'),'new user file')
  await assert.rejects(work.undo(root),/冲突/)
  assert.deepEqual(await fs.readdir(path.join(root,'收件')),['A.png','B.pdf'])
  await fs.unlink(path.join(root,'A.png'))
  await fs.writeFile(path.join(root,'收件','new.txt'),'keep')
  await work.undo(root)
  assert.deepEqual(await fs.readdir(path.join(root,'收件')),['new.txt'])
})

test('Work recovers a prepared transaction interrupted between exclusive link and unlink',async t=>{
  const {work,inv,root,moves,storage}=await setup(t)
  await work.apply(inv,moves)
  const file=path.join(storage,(await fs.readdir(storage))[0])
  const j=JSON.parse(await fs.readFile(file,'utf8'))
  j.transactions[0].state='preparing'
  await fs.writeFile(file,JSON.stringify(j))
  await fs.link(path.join(root,'收件','A.png'),path.join(root,'A.png'))
  await new WorkFiles(storage).undo(root)
  assert.deepEqual(await fs.readdir(root),['A.png','B.pdf'])
})

test('Qwen XML, GLM wrapped patches and native calls normalize to one bounded action',()=>{
  const call={name:'find',arguments:{old:'hello'}}
  const xml='<tool_call>'+JSON.stringify(call)+'</tool_call>'
  assert.deepEqual(decodeCall({content:xml}),{action:'find',old:'hello'})
  assert.deepEqual(decodeCall({content:'<tools>['+JSON.stringify(call)+']</tools>'}),{action:'find',old:'hello'})
  assert.deepEqual(decodeCall({tool_calls:[{function:{...call,index:0}}]}),{action:'find',old:'hello'})
  const nested={name:'apply_patch',arguments:{patch:{old_string:'x',new_string:'y'}}}
  assert.equal(decodeCall({content:'```json\n'+JSON.stringify(nested)+'\n```'}).replacement,'y')
  for(const content of [xml+xml,'文件内有这个例子：'+xml,JSON.stringify({...nested,arguments:{path:'outside',...nested.arguments}})])
    assert.throws(()=>decodeCall({content}))
  assert.throws(()=>decodeCall({tool_calls:[{function:call},{function:call}]}))
  assert.deepEqual(modelOptions('glm4:9b'),{})
  assert.deepEqual(modelOptions('anvil-qwen3.5:9b'),{think:false})
  for (const task of ['edit','read','work']) {
    assert.deepEqual(modelOptions('SparkLLM/Spark-X2.6-4B:latest',task),{think:false})
  }
  assert.deepEqual(modelOptions('local/spark-x2.60:latest'),{})
})

test('Rename reserves original destinations and recovery restores the original basename',async t=>{
  const {root,storage,work}=await setup(t)
  const dst=path.join(root,'收件')
  await fs.mkdir(dst)
  for (const f of ['包.tar.gz','包 (1).tar.gz']) await fs.writeFile(path.join(root,f),f)
  await fs.writeFile(path.join(dst,'包.tar.gz'),'要保留的文件')
  const inv=await work.inventory(root)
  const files=inv.files.filter(f=>f.name.endsWith('.gz')&&!f.relative.includes('/'))
  const plan=files.map(file=>({file,folder:'收件'}))
  const colliding=files.find(f=>f.name==='包.tar.gz')
  const reviewed=await work.review(inv,plan,new Map([[colliding.id,'rename']]))
  assert.equal(reviewed.rows.find(r=>r.fileId===colliding.id).to,'收件/包 (2).tar.gz')
  assert.throws(()=>work.checkOpen(root,reviewed.moves,[path.join(dst,'包 (2).tar.gz')]),/关闭/)
  await work.apply(inv,reviewed.moves)
  const journal=path.join(storage,(await fs.readdir(storage))[0])
  const j=JSON.parse(await fs.readFile(journal,'utf8'))
  j.transactions[0].state='undoing'
  await fs.writeFile(journal,JSON.stringify(j))
  await fs.link(path.join(dst,'包 (2).tar.gz'),path.join(root,colliding.name))
  await new WorkFiles(storage).undo(root)
  assert.equal(await fs.readFile(path.join(dst,'包.tar.gz'),'utf8'),'要保留的文件')
  assert.deepEqual(await fs.readdir(dst),['包.tar.gz'])
  for(const f of files) assert.equal(await fs.readFile(path.join(root,f.name),'utf8'),f.name)
})

test('Bulk choices cover both owners of a repeated name and preserve an override on a resolved collision',async t=>{
  const {root,work}=await setup(t)
  for(const folder of ['子目录','收件']) await fs.mkdir(path.join(root,folder))
  await fs.writeFile(path.join(root,'子目录','A.png'),'second')
  const blocker=path.join(root,'收件','B.pdf')
  await fs.writeFile(blocker,'existing')
  const inv=await work.inventory(root)
  const moves=inv.files.filter(f=>!f.relative.startsWith('收件/')).map(file=>({file,folder:'收件'}))
  const first=await work.review(inv,moves)
  assert.equal(first.rows.filter(row=>row.conflict).length,3)
  assert.throws(()=>previewChoices(first.rows,'conflicts','move'))
  const allSkip=await work.review(inv,moves,previewChoices(first.rows,'conflicts','skip'))
  assert.equal(allSkip.moves.length,0)
  await fs.unlink(blocker)
  const refreshed=await work.review(inv,moves,previewChoices(allSkip.rows))
  const resolved=refreshed.rows.find(row=>row.from==='B.pdf')
  assert.equal(resolved.conflict,false)
  assert.equal(resolved.choice,'skip')
  const renamed=await work.review(inv,moves,previewChoices(refreshed.rows,'conflicts','rename'))
  assert.deepEqual(renamed.rows.filter(row=>row.conflict).map(row=>row.to).sort(),['收件/A (1).png','收件/A (2).png'])
  assert.equal(renamed.rows.find(row=>row.fileId===resolved.fileId).choice,'skip')
  assert.equal(await work.canUndo(root),false)
})

test('Ordinary preview rows can be excluded, rechecked and restored without enabling arbitrary renames',async t=>{
  const {work,inv,root,moves}=await setup(t)
  const {rows}=await work.review(inv,moves)
  const file=rows.find(row=>row.from==='A.png')
  assert.throws(()=>previewChoices(rows,file.fileId,'rename'))
  assert.throws(()=>previewChoices(rows,-1,'skip'))
  const skip=await work.review(inv,moves,previewChoices(rows,file.fileId,'skip'))
  assert.equal(skip.rows.find(row=>row.from==='A.png').reason,'')
  assert.deepEqual(skip.moves.map(m=>m.file.name),['B.pdf'])
  const restore=previewChoices(skip.rows,file.fileId,'move')
  assert.deepEqual((await work.review(inv,moves,restore)).rows,rows)
  await fs.writeFile(path.join(root,'A.png'),'updated')
  await assert.rejects(work.review(inv,moves,restore),/源文件已变化/)
  await work.apply(inv,skip.moves)
  await work.undo(root)
  assert.equal(await fs.readFile(path.join(root,'A.png'),'utf8'),'updated')
  assert.deepEqual(await fs.readFile(path.join(root,'B.pdf')),Buffer.from([0,255,17]))
})

test('A new collision invalidates the reviewed name; skipped sources and existing files stay untouched',async t=>{
  const {work,inv,root,moves}=await setup(t)
  const dir=path.join(root,'收件')
  await fs.mkdir(dir)
  await fs.writeFile(path.join(dir,'A.png'),'old')
  const a=moves.find(m=>m.file.name==='A.png').file
  const rename=new Map([[a.id,'rename']])
  const before=await work.review(inv,moves,rename)
  assert.equal(before.rows.find(r=>r.fileId===a.id).to,'收件/A (1).png')
  await fs.writeFile(path.join(dir,'A (1).png'),'concurrent')
  await assert.rejects(work.apply(inv,before.moves),/同名/)
  assert.equal(await work.canUndo(root),false)
  assert.equal((await work.review(inv,moves,rename)).rows.find(r=>r.fileId===a.id).to,'收件/A (2).png')
  await fs.writeFile(path.join(root,'A.png'),'edited after preview')
  const skip=await work.review(inv,moves,new Map([[a.id,'skip']]))
  assert.deepEqual(skip.moves.map(m=>m.file.name),['B.pdf'])
  await work.apply(inv,skip.moves)
  await work.undo(root)
  assert.equal(await fs.readFile(path.join(root,'A.png'),'utf8'),'edited after preview')
  assert.equal(await fs.readFile(path.join(dir,'A (1).png'),'utf8'),'concurrent')
})

test('Nested batches reject duplicate targets before mutation and undo to original parents',async t=>{
  const {root,work,storage}=await setup(t)
  for(const dir of ['甲','乙','已存在']) await fs.mkdir(path.join(root,dir))
  for(const dir of ['甲','乙']) await fs.writeFile(path.join(root,dir,'同名.pdf'),dir)
  const inv=await work.inventory(root)
  const files=inv.files.filter(f=>f.name==='同名.pdf')
  assert.equal(files.length,2)
  await assert.rejects(work.apply(inv,files.map(file=>({file,folder:'新建/文档'}))),/同名/)
  await assert.rejects(fs.stat(path.join(root,'新建')),{code:'ENOENT'})
  assert.equal(await work.canUndo(root),false)
  const moves=files.map(file=>({file,folder:'已存在/分类/'+file.relative.split('/')[0]}))
  await work.preflight(inv,moves)
  await assert.rejects(fs.stat(path.join(root,'已存在/分类')),{code:'ENOENT'})
  await work.apply(inv,moves)
  for(const m of moves) assert.equal(await fs.readFile(path.join(root,m.folder,m.file.name),'utf8'),m.file.relative.split('/')[0])
  await new WorkFiles(storage).undo(root)
  assert.deepEqual(await fs.readdir(path.join(root,'已存在')),[])
  for(const f of files) assert.equal(await fs.readFile(path.join(root,f.relative),'utf8'),f.relative.split('/')[0])
})

test('Nested ancestry checks also cover missing descendants and protected trees',async t=>{
  const {base,root,work,storage}=await setup(t)
  const outside=path.join(base,'outside'), parent=path.join(root,'资料')
  await fs.mkdir(outside);await fs.mkdir(parent)
  await fs.writeFile(path.join(parent,'x.txt'),'inside')
  const protectedDir=path.join(root,'内部')
  await fs.mkdir(protectedDir);await fs.writeFile(path.join(protectedDir,'private.txt'),'hidden')
  const guarded=new WorkFiles(storage,[protectedDir])
  const inv=await guarded.inventory(root)
  assert.ok(!inv.files.some(f=>f.name==='private.txt'))
  const file=inv.files.find(f=>f.name==='x.txt')
  await assert.rejects(guarded.preflight(inv,[{file,folder:'内部/二层'}]))
  const junction=path.join(root,'入口')
  await fs.symlink(outside,junction,process.platform==='win32'?'junction':'dir')
  await assert.rejects(work.preflight(inv,[{file,folder:'入口/尚未创建'}]),/链接/)
  await fs.rename(parent,path.join(root,'原资料'))
  await fs.symlink(outside,parent,process.platform==='win32'?'junction':'dir')
  await assert.rejects(work.apply(inv,[{file,folder:'归档/二层'}]),/链接/)
  assert.deepEqual(await fs.readdir(outside),[])
})

test('Explicit Work requests can run without a model and mixed conditions still require interpretation',async t=>{
  const {root,work}=await setup(t)
  await fs.mkdir(path.join(root,'资料'))
  await fs.writeFile(path.join(root,'资料','B.pdf'),'nested')
  const inv=await work.inventory(root)
  const run=(request,viewOnly=false)=>planWork('',request,inv,new AbortController().signal,[],viewOnly)
  t.mock.method(globalThis,'fetch',()=>{throw Error('unexpected network request')})
  const result=await run('帮我找一下资料目录下面有哪些 PDF 文件。')
  assert.equal(result.answer,'共找到 1 个文件：\n资料/B.pdf')
  const advice=await run('怎样把资料目录的 PDF 移入「归档」？先讲讲步骤，暂时别动。')
  assert.deepEqual(advice.moves,[])
  assert.match(advice.answer,/整理预览.*确认移动.*撤销上次整理/)
  for(const model of ['qwen2.5-coder:1.5b-base','llava:7b','llava-llama3:8b']){
    const weak=request=>planWork(model,request,inv,new AbortController().signal)
    const unclear=await weak('把适合展示的素材移入「审阅」。')
    assert.deepEqual(unclear.moves,[])
    assert.match(unclear.answer,/请指定相对路径/)
    const explicit=await weak('把所有图片移入「审阅」。')
    assert.deepEqual(explicit.moves.map(m=>m.file.name),['A.png'])
  }
  const move=await run('麻烦将资料/B.pdf挪到「归档/资料」。')
  assert.deepEqual(move.moves.map(m=>[m.file.relative,m.folder]),[['资料/B.pdf','归档/资料']])
  assert.equal(await fs.readFile(path.join(root,'资料','B.pdf'),'utf8'),'nested')
  const ambiguous=await run('请把 B.pdf 放进「归档」。')
  assert.deepEqual(ambiguous.moves,[])
  assert.match(ambiguous.answer,/同名文件/)
  const qualified=await run('把 ./B.pdf 移入「归档」。')
  assert.deepEqual(qualified.moves.map(m=>m.file.relative),['B.pdf'])
  const top=await run('只列出当前目录的文件，不要移动。')
  assert.doesNotMatch(top.answer,/资料\//)
  const children=await run('列出资料目录的子目录中的 PDF 文件。')
  assert.match(children.answer,/共找到 0 个/)
  const inclusive=await run('列出资料目录及其子目录中的 PDF 文件。')
  assert.match(inclusive.answer,/资料\/B.pdf/)
  await assert.rejects(run('把资料目录下的 PDF 移到「归档」，但跳过今天的文件。'),/需要模型判断/)
  await assert.rejects(run('把资料/B.pdf挪到「归档」。',true),/需要模型判断/)
  await assert.rejects(planWork('','列出所有文件',inv,AbortSignal.abort()),{name:'AbortError'})
})

test('Counted categories reject incomplete previews and clarify ambiguous quantities',async t=>{
  const {work,root}=await setup(t)
  await fs.writeFile(path.join(root,'cover.JPG'),'image')
  const inv=await work.inventory(root)
  const ids=inv.files.filter(f=>/jpg|png/i.test(f.name)).map(f=>f.id)
  t.mock.method(globalThis,'fetch',()=>{throw Error('unexpected network request')})
  const run=n=>planWork('local','只把'+n+'张图片放入「备查」，其余文件保持原位。',inv,new AbortController().signal)
  assert.deepEqual((await run('一')).moves,[])
  assert.deepEqual((await run('两')).moves.map(m=>m.file.id),ids)
})

test('Recursive lookup searches beyond a compact model inventory and returns exact paths',async t=>{
  const {root,work}=await setup(t)
  await fs.mkdir(path.join(root,'子目录'))
  for(let i=0;i<125;i++) await fs.writeFile(path.join(root,'子目录',i+'.txt'),'')
  await fs.writeFile(path.join(root,'子目录','目标.PDF'),'')
  const inv=await work.inventory(root)
  const requests=[]
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(url.endsWith('/tags')) return Response.json({models:[{name:'local'}]})
    const body=JSON.parse(options.body)
    requests.push(JSON.parse(body.messages.at(-1).content))
    return Response.json({message:{content:JSON.stringify({action:'find',within:'子目录',ext:'pdf'})}})
  })
  const result=await planWork('local','Find PDF documents in the folder 子目录',inv,new AbortController().signal)
  assert.equal(result.answer.split('\n')[1],'子目录/目标.PDF')
  assert.deepEqual(result.moves,[])
  assert.deepEqual(requests[0].files,[])
  assert.equal(requests[0].count,128)
})

test('Undo reads 0.1.2 journals with basename-only sources',async t=>{
  const {root,work,storage,inv,moves}=await setup(t)
  await work.apply(inv,moves)
  const journal=path.join(storage,(await fs.readdir(storage))[0])
  const j=JSON.parse(await fs.readFile(journal,'utf8'))
  for(const m of j.transactions[0].moves){delete m.file.relative;delete m.file.parentId}
  await fs.writeFile(journal,JSON.stringify(j))
  assert.equal(await new WorkFiles(storage).undo(root),false)
  assert.deepEqual(await fs.readdir(root),['A.png','B.pdf'])
})

test('Work read-only and subset restrictions also apply to malformed model replies',async t=>{
  const {inv}=await setup(t)
  let action
  t.mock.method(globalThis,'fetch', async url=>url.endsWith('/tags') ? Response.json({models:[{name:'local'}]}) :
    Response.json({message:{content:JSON.stringify(action)}}))
  action={action:'group_type'}
  await assert.rejects(planWork('local','只列出，不要整理',inv,new AbortController().signal),/不支持/)
  await assert.rejects(planWork('local','只把图片放到图片目录',inv,new AbortController().signal),/不支持/)
  await assert.rejects(planWork('local','把文件移入归档',inv,new AbortController().signal,[],true),/不支持/)
  action={action:'move',ids:[1],folder:'abc',path:'..'}
  await assert.rejects(planWork('local','整理',inv,new AbortController().signal),/不支持/)
})

test('Semantic sorting binds source paths and destinations, and content-only evidence cannot authorize a move',async t=>{
  const {inv}=await setup(t)
  const signal=new AbortController().signal
  let action
  t.mock.method(globalThis,'fetch',async url=>url.endsWith('/tags')?Response.json({models:[{name:'local'}]}):
    Response.json({message:{content:JSON.stringify(action)}}))
  const run=()=>planWork('local','按用途整理到「展示」和「备查」两个目录。',inv,signal)
  for(const assignments of [{'A.png':'展示'},{'../A.png':'展示','B.pdf':''},{'A.png':'外部','B.pdf':''}]){
    action={action:'classify',assignments}
    await assert.rejects(run())
  }
  action={action:'classify',assignments:{'A.png':'展示','B.pdf':''}}
  assert.deepEqual((await run()).moves.map(m=>[m.file.name,m.folder]),[['A.png','展示']])
  action={action:'move',ids:[1],folder:'复核'}
  await assert.rejects(planWork('local','把正文写有条款的材料归入「复核」。',inv,signal),/不支持/)
  for(const assignments of [{'A.png':'../上级','B.pdf':''},{'A.png':'资料/小组','B.pdf':''},{'A.png':'现场'}]){
    action={action:'classify',assignments}
    await assert.rejects(planWork('local','按主题整理，目录名由你决定。',inv,signal))
  }
  action={action:'classify',assignments:{'A.png':'现场','B.pdf':'资料'}}
  assert.deepEqual((await planWork('local','按主题整理，目录名由你决定。',inv,signal)).moves.map(m=>m.folder),['现场','资料'])
  await assert.rejects(planWork('local','按主题整理成三个目录，目录名由你决定。',inv,signal),/3 个目录/)
})

test('Spark binds each classification to the requested file and discards incomplete batches',async t=>{
  const {inv,root}=await setup(t)
  const model='SparkLLM/Spark-X2.6-4B:latest'
  const [first,second]=inv.files
  let last
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    if(url.endsWith('/tags')) return Response.json({models:[{name:model}]})
    const request=JSON.parse(options.body)
    assert.equal(request.think,false)
    const {file}=JSON.parse(request.messages.at(-1).content)
    assert.ok([first.name,second.name].includes(file))
    return Response.json(file===first.name ? {message:{content:'{"basis":"适合展示","folder":"展示"}'}} : last)
  })
  const plan=()=>planWork(model,'按用途整理到「展示」和「待审」两个目录。',inv,new AbortController().signal)
  for(last of [
    {message:{content:'{"basis":"归档","folder":"../越界"}'}},
    {message:{content:'{"basis":"复核","folder":"待审","file":"different"}'}},
    {done_reason:'length',message:{content:'{"basis":"复核","folder":"待审"}'}}
  ]) await assert.rejects(plan(),/目标|格式|未完成/)
  last={message:{content:'{"basis":"保留","folder":"原位:不移动"}'}}
  assert.deepEqual((await plan()).moves.map(m=>[m.file.id,m.folder]),[[first.id,'展示']])
  last={message:{content:'{"basis":"需要复核","folder":"待审"}'}}
  const withHold=await planWork(model,'按用途整理到「展示」和「待审」两个目录，'+first.name+'保持原位。',inv,new AbortController().signal)
  assert.deepEqual(withHold.moves.map(m=>[m.file.id,m.folder]),[[second.id,'待审']])
  assert.deepEqual((await fs.readdir(root)).sort(),['A.png','B.pdf'])
})

test('Spark named groups reject foreign or repeated IDs and preserve explicit exclusions',async t=>{
  const {inv}=await setup(t)
  const model='SparkLLM/Spark-X2.6-4B:q8_0'
  const [first,second]=inv.files
  let groups
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    if(url.endsWith('/tags')) return Response.json({models:[{name:model}]})
    const req=JSON.parse(options.body)
    assert.equal(req.think,false)
    assert.deepEqual(JSON.parse(req.messages.at(-1).content).files.map(f=>f.id),[first.id])
    return Response.json({message:{content:JSON.stringify({basis:'按业务归组',groups})}})
  })
  const plan=()=>planWork(model,'按主题整理，目录名由你决定。'+second.name+'保持原位。',inv,new AbortController().signal)
  for(groups of [
    [{folder:'归档',ids:[second.id]}],
    [{folder:'归档',ids:[first.id,first.id]}],
    [{folder:'../其他',ids:[first.id]}]
  ]) await assert.rejects(plan())
  groups=[{folder:'归档',ids:[first.id]}]
  assert.deepEqual((await plan()).moves.map(m=>[m.file.id,m.folder]),[[first.id,'归档']])
})

test('A truncated completion cannot produce a semantic move preview',async t=>{
  const {inv,root}=await setup(t)
  t.mock.method(globalThis,'fetch',async url=>url.endsWith('/tags') ? Response.json({models:[{name:'qwen2.5-coder:7b'}]}) :
    Response.json({done_reason:'length',message:{content:JSON.stringify({action:'classify',assignments:{'A.png':'展示','B.pdf':''}})}}))
  await assert.rejects(planWork('qwen2.5-coder:7b','把适合展出的成品放入「展示」。',inv,new AbortController().signal),/未完成/)
  await assert.rejects(fs.stat(path.join(root,'展示')),{code:'ENOENT'})
})

test('A late edit to a pending file does not block rollback of the earlier moves',async t=>{
  const {work,inv,root,moves,storage}=await setup(t)
  const first=path.join(root,moves[0].file.name)
  const second=path.join(root,moves[1].file.name)
  const unlink=fs.unlink
  t.mock.method(fs,'unlink',async file=>{
    await unlink(file)
    if(file===first)await fs.writeFile(second,'edited externally')
  })
  await assert.rejects(work.apply(inv,moves),/变化/)
  assert.deepEqual(await fs.readFile(first),Buffer.from([0,255,17]))
  assert.equal(await fs.readFile(second,'utf8'),'edited externally')
  assert.equal(await new WorkFiles(storage).canUndo(root),false)
  assert.deepEqual(await fs.readdir(root),['A.png','B.pdf'])
})

test('Repeated Work confirmations cannot race on the same journal across hosts',async t=>{
  const {work,inv,root,moves,storage}=await setup(t)
  const other=new WorkFiles(storage)
  const first=work.apply(inv,[moves[0]])
  const second=other.apply(inv,[moves[1]])
  const result=await Promise.allSettled([first,second])
  assert.deepEqual(result.map(r=>r.status),['fulfilled','rejected'])
  assert.match(result[1].reason.message,/正在/)
  await other.apply(inv,[moves[1]])
  assert.equal(await work.undo(root),true)
  assert.equal(await other.undo(root),false)
  assert.deepEqual(await fs.readdir(root),['A.png','B.pdf'])
})

test('Cancellation during a Work batch rolls back the committed prefix',async t=>{
  const {work,inv,root,moves,storage}=await setup(t)
  const cancel=new AbortController()
  const link=fs.link
  t.mock.method(fs,'link',async (src,dst)=>{
    await link(src,dst)
    cancel.abort(Error('取消整理'))
  })
  await assert.rejects(work.apply(inv,moves,cancel.signal),/取消整理/)
  assert.deepEqual(await fs.readdir(root),['A.png','B.pdf'])
  assert.equal(await new WorkFiles(storage).canUndo(root),false)
})

test('cancellation during publication rolls back instead of reporting a cancelled but applied batch',async t=>{
  const {work,inv,root,moves,storage}=await setup(t)
  const controller=new AbortController(),rename=fs.rename
  t.mock.method(fs,'rename',async (from,to)=>{
    await rename(from,to)
    if(path.dirname(to)===storage){
      const journal=JSON.parse(await fs.readFile(to,'utf8'))
      if(journal.transactions.at(-1)?.state==='applied')controller.abort(Error('撤回授权'))
    }
  })
  await assert.rejects(work.apply(inv,moves,controller.signal),/撤回授权/)
  assert.deepEqual(await fs.readdir(root),['A.png','B.pdf'])
  assert.equal(await new WorkFiles(storage).canUndo(root),false)
})
test('restarting a failed rollback skips an externally edited source that was never linked',async t=>{
  const {work,inv,root,moves,storage}=await setup(t)
  const first=path.join(root,moves[0].file.name),second=path.join(root,moves[1].file.name)
  const link=fs.link,unlink=fs.unlink
  let interrupt=true
  t.mock.method(fs,'unlink',async file=>{
    await unlink(file)
    if(file===first)await fs.writeFile(second,'external')
  })
  t.mock.method(fs,'link',async (src,dst)=>{
    if(dst===first && interrupt){interrupt=false;throw Error('temporary conflict')}
    return link(src,dst)
  })
  await assert.rejects(work.apply(inv,moves),/整理中断/)
  const restarted=new WorkFiles(storage)
  assert.equal(await restarted.canUndo(root),true)
  assert.equal(await restarted.undo(root),false)
  assert.deepEqual(await fs.readFile(first),Buffer.from([0,255,17]))
  assert.equal(await fs.readFile(second,'utf8'),'external')
  assert.deepEqual(await fs.readdir(root),['A.png','B.pdf'])
})
test('Recovery validates the whole journal before touching the first file',async t=>{
  const {work,inv,root,moves,storage}=await setup(t)
  await work.apply(inv,moves)
  const file=path.join(storage,(await fs.readdir(storage))[0])
  const original=await fs.readFile(file,'utf8')
  const data=JSON.parse(original)
  data.transactions[0].state='undoing'
  data.transactions[0].moves[0].file.relative='../bad'
  await fs.writeFile(file,JSON.stringify(data))
  await assert.rejects(new WorkFiles(storage).undo(root),/路径/)
  assert.deepEqual(await fs.readdir(path.join(root,'收件')),['A.png','B.pdf'])
  await fs.writeFile(file,original)
  assert.equal(await work.undo(root),false)
})
