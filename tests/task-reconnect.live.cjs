// Run with ANVIL_BACKEND_REPO pointing to the native backend and a local Ollama service.
require('tsx/cjs')
const {test} = require('node:test')
const assert = require('node:assert/strict')
const {spawn} = require('node:child_process')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const {setTimeout: delay} = require('node:timers/promises')
const {once} = require('node:events')
const {BackendClient} = require('../src/main/anvil-client.ts')
const {WorkOrderSubscription} = require('../src/main/anvil-events.ts')
const {stopProcess} = require('../src/main/process-host.ts')

const server = `
import json, os, socket
from pathlib import Path
from anvil import configure
configure()
from core.paths import ensure_core_on_path
ensure_core_on_path()
import commit, uvicorn
from gateway import app as gateway
from service.app import build_app
from scripts.bench_agent_edit import SOURCE, TEST

area = Path(os.environ['LOCAL_IDE_RUNTIME']).parent
project = area / 'project'
project.mkdir()
(project / 'limits.py').write_text(SOURCE, encoding='utf8')
(project / 'test_limits.py').write_text(TEST, encoding='utf8')
original_post = gateway.post_ollama
def post(*args, **kwargs):
    (area / 'inference').touch()
    return original_post(*args, **kwargs)
gateway.post_ollama = post
original_commit = commit.commit_verified
def counted_commit(*args, **kwargs):
    result = original_commit(*args, **kwargs)
    with (area / 'commits').open('a') as f:
        print('committed', file=f)
    return result
commit.commit_verified = counted_commit
sock = socket.socket()
sock.bind(('127.0.0.1', 0))
app = build_app()
print(json.dumps(sock.getsockname()[1]), flush=True)
uvicorn.Server(uvicorn.Config(app,log_level='error')).run(sockets=[sock])
`

async function until(check,timeout=90000) {
  const end=Date.now()+timeout
  while(Date.now()<end){if(await check())return; await delay(50)}
  throw Error('Timed out waiting for '+check)
}
for(const [adapter,model] of [['mythos','fableforge-ai/mythos-v2-8b:latest'],['qwen3.5','anvil-qwen3.5:9b']]){
  test(model+' disconnect, cancel and resubmit',{timeout:360000},async t=>{
    const repo=process.env.ANVIL_BACKEND_REPO
    assert.ok(repo,'Set ANVIL_BACKEND_REPO')
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'anvil-live-reconnect-'))
    const project=path.join(root,'project')
    const child=spawn(path.join(repo,'.venv/Scripts/python.exe'),['-u','-c',server],{
      cwd:repo,windowsHide:true,stdio:['ignore','pipe','inherit'],
      env:{...process.env,LOCAL_IDE_RUNTIME:path.join(root,'.runtime'),ANVIL_HR:'0',
        ANVIL_INTEGRATION_LOG_DIR:path.join(root,'logs'),LOCAL_IDE_ALLOWED_ROOTS:project}
    })
    const subs=[]
    let client
    t.after(async()=>{
      subs.forEach(s=>s.close());client?.close()
      const exited=child.exitCode===null && child.signalCode===null ? once(child,'exit') : Promise.resolve()
      stopProcess(child); await exited
      await fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100})
    })
    const [line]=await once(child.stdout,'data')
    client=new BackendClient(()=>({anvilRepo:root,anvilPort:Number(line.toString().trim())}))
    await until(async()=>(await client.request('GET','/health')).status===200)
    const file=path.join(project,'limits.py')
    const source=await fs.readFile(file,'utf8')
    const payload={adapter,model,workdir:project,target:'limits.py',test_path:'test_limits.py',
      task:'只把 evening_limit 的返回值改为 19，保持 daytime_limit 的行为。'}
    async function create(){
      const r=await client.request('POST','/wo',payload)
      assert.equal(r.status,200,JSON.stringify(r))
      return r.data.wo_id
    }
    function follow(id){
      const events=[]
      let sub, reconnectGate, reconnect
      const transport={
        url:route=>client.url(route),
        headers:async()=>{await reconnectGate; return client.headers()}
      }
      const done=new Promise(resolve=>{
        sub=new WorkOrderSubscription(transport,id,event=>events.push(event),resolve,650)
      })
      subs.push(sub)
      return {sub,events,done,
        hold(){reconnectGate=new Promise(resolve=>{reconnect=resolve})},
        resume(){reconnect?.()}
      }
    }
    async function cut(watch){
      await until(()=>watch.events.some(e=>e.kind==='progress'))
      watch.sub.req.destroy(new Error('test: disconnect event socket'))
    }
    async function verify(watch,id){
      await watch.done
      assert.equal(watch.events.at(-1).kind,'stream_end')
      assert.ok(!watch.events.at(-1).error)
      assert.ok(watch.events.filter(e=>e.kind==='snapshot').length>=2)
      const replay=follow(id)
      await replay.done
      const seq=watch.events.filter(e=>e.seq).map(e=>e.seq)
      assert.deepEqual(seq,replay.events.filter(e=>e.seq).map(e=>e.seq))
      assert.deepEqual(seq,Array.from({length:seq.length},(_,i)=>i+1))
      return seq.length
    }
    const first=await create(), canceled=follow(first)
    await until(()=>fs.access(path.join(root,'inference')).then(()=>true,()=>false))
    await cut(canceled)
    const cancel=await client.request('POST','/wo/'+first+'/cancel',{})
    assert.equal(cancel.data.ok,true)
    assert.ok(['cancelling','cancelled'].includes(cancel.data.status))
    assert.equal((await client.request('POST','/wo/'+first+'/cancel',{})).data.ok,true)
    const second=await create(), retry=follow(second)
    assert.notEqual(first,second)
    await until(()=>retry.events.some(e=>e.kind==='progress' && e.node==='edit'))
    retry.hold()
    const beforeDrop=retry.events.filter(e=>e.seq).length
    await cut(retry)
    try {
      await until(async()=>{
        const snapshot=(await client.request('GET','/wo/'+second)).data
        return snapshot && !['pending','running'].includes(snapshot.status)
      },180000)
    } finally {retry.resume()}
    const canceledEvents=await verify(canceled,first)
    assert.equal((await client.request('GET','/wo/'+first)).data.status,'cancelled')
    assert.equal(canceled.events.filter(e=>e.kind==='status' && e.status==='cancelling').length,1)
    const retryEvents=await verify(retry,second)
    const recovered=retryEvents-beforeDrop
    assert.ok(recovered>0)
    const result=(await client.request('GET','/wo/'+second)).data
    assert.equal(result.status,'awaiting_confirm',JSON.stringify([result.error,result.questions,result.timeline?.slice(-3)]))
    assert.equal(await fs.readFile(file,'utf8'),source)
    assert.equal((await client.request('POST','/wo/'+first+'/confirm',{})).status,409)
    const endpoint='/wo/'+second+'/confirm'
    const confirmations=await Promise.all([1,2].map(()=>client.request('POST',endpoint,{approve:true})))
    assert.deepEqual(confirmations.map(r=>r.status).sort(),[200,409])
    const expected=source.replace(/(def evening_limit[^\n]*\r?\n    return )12/,(_,prefix)=>prefix+'19')
    assert.notEqual(expected,source)
    assert.equal(await fs.readFile(file,'utf8'),expected)
    assert.equal((await fs.readFile(path.join(root,'commits'),'utf8')).trim(),'committed')
    t.diagnostic(JSON.stringify({model,canceledEvents,retryEvents,recovered,commits:1}))
  })
}
