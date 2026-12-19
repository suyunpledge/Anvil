const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const esbuild = require('esbuild')

test('concurrent catalog users share discovery; cancellation is per caller',async t=>{
  require('tsx/cjs')
  const {models,modelEndpoint}=require('../src/main/local-chat.ts')
  let count=0, finish
  t.mock.method(globalThis,'fetch',async()=>{
    count++
    return new Promise(resolve=>{finish=()=>resolve(Response.json({models:[{name:'local'}]}))})
  })
  const ctrl=new AbortController()
  const canceled=modelEndpoint('local',ctrl.signal)
  const waiting=Array.from({length:9},()=>models())
  ctrl.abort()
  await assert.rejects(canceled,{name:'AbortError'})
  finish()
  const lists=await Promise.all(waiting)
  assert.equal(count,1)
  assert.deepEqual(lists[0],['local'])
  const refresh=models()
  finish()
  await refresh
  assert.equal(count,2)
})

test('only the last cancelled catalog user aborts discovery and a retry owns a fresh probe',async t=>{
  require('tsx/cjs')
  const {models,modelEndpoint}=require('../src/main/local-chat.ts')
  const probes=[]
  t.mock.method(globalThis,'fetch',(url,{signal})=>new Promise((resolve,reject)=>{
    probes.push({url,signal,resolve,reject})
  }))
  const first=new AbortController(),second=new AbortController()
  const a=modelEndpoint('local',first.signal)
  const b=modelEndpoint('local',second.signal)
  assert.equal(probes.length,1)
  first.abort(Error('取消一'))
  await assert.rejects(a,/取消一/)
  assert.equal(probes[0].signal.aborted,false)
  second.abort(Error('取消二'))
  await assert.rejects(b,/取消二/)
  const retry=modelEndpoint('local')
  const aborted=probes[0].signal.aborted
  // A transport may settle late. This must neither trigger failover nor erase
  // the new in-flight probe when the old promise finishes.
  probes[0].reject(Error('delayed disconnect'))
  await new Promise(resolve=>setImmediate(resolve))
  const shared=models()
  for(const probe of probes.slice(1))probe.resolve(Response.json({models:[{name:'local'}]}))
  const [url,names]=await Promise.all([retry,shared])
  assert.equal(aborted,true)
  assert.equal(probes.length,2)
  assert.equal(probes[0].url,probes[1].url)
  assert.deepEqual(names,['local'])
  assert.equal(url,probes[1].url.replace('/api/tags','/api/chat'))
})
test('an already cancelled endpoint never begins catalog discovery',async t=>{
  require('tsx/cjs')
  const {modelEndpoint}=require('../src/main/local-chat.ts')
  let requests=0
  t.mock.method(globalThis,'fetch',async()=>{requests++;return Response.json({models:[]})})
  await assert.rejects(modelEndpoint('local',AbortSignal.abort(Error('已取消'))),/已取消/)
  assert.equal(requests,0)
})

test('AI edits require an exact base and undo survives a new host', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'anvil-chat-test-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const bundle = path.join(root, 'files.cjs')
  esbuild.buildSync({ entryPoints: [path.join(__dirname, '../src/main/chat-files.ts')], outfile: bundle,
    platform: 'node', format: 'cjs', bundle: true })
  const { EditHistory, snapshot } = require(bundle)
  const journal = path.join(root, 'journal')
  const file = path.join(root, '例子.py')
  const old = '\uFEFFprint(1)\r\n', next = '\uFEFFprint(2)\r\n'
  await fs.writeFile(file, old)
  const history = new EditHistory(journal)
  const changes = await Promise.allSettled([history.change(file, old, next), history.change(file, old, next)])
  assert.equal(changes.filter(c => c.status === 'fulfilled').length, 1)
  const restarted = new EditHistory(journal)
  assert.equal(await restarted.canUndo(file), true)
  await fs.writeFile(file, 'external change')
  await assert.rejects(restarted.change(file, 'external change'), /变化/)
  assert.equal(await fs.readFile(file, 'utf8'), 'external change')
  await fs.writeFile(file, next)
  await restarted.change(file, next)
  assert.equal(await fs.readFile(file, 'utf8'), old)
  assert.equal(await restarted.canUndo(file), false)
  await fs.link(file, path.join(root, 'alias.py'))
  await assert.rejects(snapshot(file), /硬链接/)
  const alias = path.join(root, 'alias-dir')
  await fs.symlink(journal, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await fs.writeFile(path.join(journal, 'source.py'), 'a')
  await assert.rejects(snapshot(path.join(alias, 'source.py')), /链接/)
})

test('local model repairs invalid tool requests before producing a reviewable change', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'anvil-tools-test-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const bundle = path.join(root, 'local.cjs')
  esbuild.buildSync({ entryPoints: [path.join(__dirname, '../src/main/local-chat.ts')], outfile: bundle,
    platform: 'node', format: 'cjs', bundle: true })
  const { generate } = require(bundle)
  const replies = [
    { action: 'replace', old: 'n', replacement: 'x', path: 'another.py' },
    { action: 'find', old: 'return' },
    { action: 'read', line: 2 },
    { action: 'replace', old: 'n', replacement: 'n + 1' },
    { action: 'choose', candidate: 3 }
  ]
  const inputs = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/tags')) return Response.json({ models: [{ name: 'test-coder' }] })
    inputs.push(JSON.parse(options.body).messages.at(-1).content)
    return Response.json({ message: { content: JSON.stringify({ message: 'ok', ...replies.shift() }) } })
  })
  const before = 'n = 1\r\nreturn n\r\n'
  const result = await generate('test-coder', 'edit', 'sample.py', before, [], new AbortController().signal)
  assert.match(inputs[1], /额外字段/)
  assert.equal(JSON.parse(inputs[2]).startLine, 2)
  assert.equal(JSON.parse(inputs[3]).text, 'return n\n')
  assert.equal(JSON.parse(inputs[4]).candidates.length, 3)
  assert.equal(result.draft.line, 2)
  assert.deepEqual(result.tools, ['已读取授权文件', '搜索文本', '读取片段', '定位第 2 行', '提议替换'])
  assert.equal(result.draft.after, 'n = 1\r\nreturn n + 1\r\n')
  const ask = (prompt, file = '') => generate('test-coder', prompt, file, file ? before : '', [], new AbortController().signal)
  const count = inputs.length
  assert.equal((await ask('帮我改一下当前文件')).needsFile, true)
  assert.equal(inputs.length, count)
  replies.push({ action: 'reply', message: '请把文件贴过来。' })
  assert.equal((await ask('继续上一步')).needsFile, true)
  replies.push({ action: 'reply', message: '闭包会捕获外层作用域。' })
  assert.equal((await ask('什么是闭包？')).needsFile, false)
  replies.push({ action: 'reply', message: '请贴出代码。' },
    { action: 'replace', old: 'return n', replacement: 'return n + 2' })
  assert.equal((await ask('继续修改', 'sample.py')).draft.after, 'n = 1\r\nreturn n + 2\r\n')
  assert.equal(JSON.parse(inputs.at(-1)).text, before)
  replies.push({ action: 'reply', message: '请把文件贴过来。' }, { action: 'select_file' })
  const stalled = await ask('继续修改', 'sample.py')
  assert.equal(stalled.needsFile, false)
  assert.match(stalled.answer, /已读取「sample.py」/)
  assert.equal(stalled.draft, undefined)
  replies.push({ action: 'replace', old: '1', replacement: '9' }, { action: 'reply', message: '值为 1' })
  const readOnly = await ask('只解释变量 n，不要修改代码。', 'sample.py')
  assert.equal(readOnly.draft, undefined)
  assert.match(inputs.at(-1), /只读/)
  replies.push({ action: 'replace', old: 'n', replacement: 'other' }, { action: 'choose', candidate: 99 },
    { action: 'reply', message: '请确认目标行。' })
  assert.equal((await ask('更名', 'sample.py')).draft, undefined)
  assert.match(inputs.at(-1), /候选位置无效/)
  replies.push({ action: 'replace', old: '1', replacement: '8' }, { action: 'reply', message: '仅查看' })
  const locked=await generate('test-coder','把 n 改成 8','sample.py',before,[],new AbortController().signal,true)
  assert.equal(locked.draft,undefined)
  replies.push({action:'reply',message:'正在回答问题...'}, {action:'reply',message:'1'})
  const concrete=await generate('test-coder','只回答 n 的值','sample.py',before,[],new AbortController().signal,true)
  assert.equal(concrete.answer,'1')
  const scopes='const east = {\r\n  id: 1\r\n};\r\nconst west = {\r\n  id: 1\r\n};'
  replies.push({action:'replace',old:scopes,replacement:scopes.replaceAll('id: 1','id: 3')},
    {action:'replace',old:'id: 1',replacement:'id: 3'})
  const scoped=await generate('test-coder','将 west 的 id 改为 3','a.ts',scopes,[],new AbortController().signal)
  assert.match(inputs.at(-1),/不同声明/)
  assert.equal(scoped.draft.after,scopes.replace('west = {\r\n  id: 1','west = {\r\n  id: 3'))
  replies.push({action:'reply',message:'我已经把 n 改成 8。'},
    {action:'replace',old:'n = 1',replacement:'n = 8'})
  const repaired=await ask('请把 n 改为 8','sample.py')
  assert.match(inputs.at(-1),/尚无修改提议/)
  assert.equal(repaired.draft.after,before.replace('n = 1','n = 8'))
  const constants = 'const early = 51;\r\nconst late = 51;\r\n'
  replies.push({action:'replace',old:'const early = 51;',replacement:'const early = 47;'},
    {action:'replace',old:'const late = 51;',replacement:'const late = 47;'})
  const numeric = await generate('test-coder','只把 late 的值减少 4。','limits.ts',constants,[],new AbortController().signal)
  assert.match(inputs.at(-1), /只修改这行：const late = 51;/)
  assert.equal(numeric.draft.after, 'const early = 51;\r\nconst late = 47;\r\n')
  replies.push({action:'replace',old:'const late = 51;',replacement:'const late = 4;'},
    {action:'replace',old:'const late = 51;',replacement:'const late = 47;'})
  const literal = await generate('test-coder','只把 late 的值减少 4，保持数字字面量。','limits.ts',constants,[],new AbortController().signal)
  assert.match(inputs.at(-1), /整数调整结果是：const late = 47;/)
  assert.equal(literal.draft.after,numeric.draft.after)
  assert.equal(replies.length, 0)
})

test('A structured patch cannot survive a truncated, failed or cancelled model turn',async t=>{
  require('tsx/cjs')
  const {generate}=require('../src/main/local-chat.ts')
  const call={message:{content:JSON.stringify({action:'replace',old:'old',replacement:'new'})}}
  let result,requests=0,cancel=false
  const turn=new AbortController()
  t.mock.method(global,'fetch',async url=>{
    if(url.endsWith('/tags'))return Response.json({models:[{name:'local'}]})
    requests++
    if(cancel)turn.abort(Error('任务已取消'))
    return Response.json(result)
  })
  const run=()=>generate('local','edit','file.ts','old',[],turn.signal)
  for(const invalid of [{done_reason:'length'},{done:false},{error:'offline'}]){
    result={...call,...invalid}
    await assert.rejects(run(),/未完成|失败/)
  }
  result=call
  assert.equal((await run()).draft.after,'new')
  cancel=true
  await assert.rejects(run(),/任务已取消/)
  assert.equal(requests,5)
})

test('Queued Code writes check revocation before the final replacement',async t=>{
  require('tsx/cjs')
  const {EditHistory}=require('../src/main/chat-files.ts')
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'anvil-revoke-')))
  t.after(()=>fs.rm(root,{recursive:true,force:true}))
  const file=path.join(root,'file.ts')
  await fs.writeFile(file,'before')
  const history=new EditHistory(path.join(root,'undo'))
  const turn=new AbortController()
  const rename=fs.rename
  t.mock.method(fs,'rename',async (from,to)=>{
    await rename(from,to)
    if(to.endsWith('.json'))turn.abort(Error('已撤回'))
  })
  await assert.rejects(history.change(file,'before','after',turn.signal),/已撤回/)
  assert.equal(await fs.readFile(file,'utf8'),'before')
  assert.equal(await history.canUndo(file),false)
})
