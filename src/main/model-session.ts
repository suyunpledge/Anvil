import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { freemem, setPriority, constants } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { isModeModel, qwenV8 } from '../shared/mode-models'
import { stopProcess } from './process-host'

type Worker = {origin:string, closed:Promise<void>, stop:()=>void}
type Loaded = {name:string,size:number,size_vram:number}
const run = promisify(execFile)
const timeout = (ms:number, signal?:AbortSignal) => signal ? AbortSignal.any([signal,AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)

async function loopbackPort():Promise<number>{
  const server=createServer()
  return new Promise((resolve,reject)=>{
    server.once('error',reject)
    server.listen(0,'127.0.0.1',()=>{
      const address=server.address()
      server.close(()=>address && typeof address==='object' ? resolve(address.port) : reject(Error('本地端口不可用')))
    })
  })
}
export function inferenceEnv(parent:NodeJS.ProcessEnv,port:number,models:string,vulkan=false) {
  const base=Object.fromEntries(Object.entries(parent).filter(([name])=>!name.startsWith('LLAMA_ARG_')))
  return {...base,OLLAMA_HOST:'127.0.0.1:'+port,...(models?{OLLAMA_MODELS:models}:{}),
    OLLAMA_NUM_PARALLEL:'1',OLLAMA_MAX_LOADED_MODELS:'1',OLLAMA_NO_CLOUD:'1',
    OLLAMA_FLASH_ATTENTION:'1',CUDA_VISIBLE_DEVICES:'0',CUDA_MODULE_LOADING:'LAZY',
    GGML_CUDA_NO_PINNED:'1',GGML_CUDA_DISABLE_GRAPHS:'1',LLAMA_ARG_CTX_CHECKPOINTS:'0',
    LLAMA_ARG_CACHE_RAM:'0',LLAMA_ARG_NO_HOST:'1',LLAMA_ARG_REPACK:'0',
    LLAMA_ARG_OVERRIDE_TENSOR:'token_embd.weight=CUDA0',GOMAXPROCS:'2',
    ...(vulkan ? { OLLAMA_VULKAN:'1',OLLAMA_LLM_LIBRARY:'vulkan',CUDA_VISIBLE_DEVICES:'-1',
      GGML_VK_VISIBLE_DEVICES:'0',LLAMA_ARG_OVERRIDE_TENSOR:'token_embd.weight=Vulkan0',
      LLAMA_ARG_LOAD_MODE:'none' } : {})}
}
async function discreteVulkan(exe:string, signal: AbortSignal) {
  const lib=path.join(path.dirname(exe),'lib/ollama')
  const vk=path.join(lib,'vulkan')
  const env={...process.env,GGML_BACKEND_PATH:path.join(vk,'ggml-vulkan.dll'),PATH:vk+';'+process.env.PATH}
  const devices=await run(path.join(lib,'llama-server.exe'),['--list-devices'],{env,windowsHide:true,timeout:4500,signal}).catch(()=>null)
  return !!devices && /Vulkan0:\s*NVIDIA\b/i.test(devices.stdout+devices.stderr)
}
async function startWorker(signal: AbortSignal):Promise<Worker> {
  signal.throwIfAborted()
  const exe=path.join(process.env.LOCALAPPDATA || '', 'Programs/Ollama/ollama.exe')
  const shell=path.join(process.env.SystemRoot||'C:/Windows','System32/WindowsPowerShell/v1.0/powershell.exe')
  const models=process.env.OLLAMA_MODELS || (await run(shell,['-NoProfile','-NonInteractive','-Command',
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Environment]::GetEnvironmentVariable('OLLAMA_MODELS','User')"],
    {windowsHide:true,timeout:5000,signal})).stdout.trim()
  signal.throwIfAborted()
  const port=await loopbackPort()
  signal.throwIfAborted()
  const vulkan = await discreteVulkan(exe, signal)
  signal.throwIfAborted()
  const child:ChildProcess=spawn(exe,['serve'],{windowsHide:true,stdio:'ignore',env:inferenceEnv(process.env,port,models,vulkan)})
  const closed=new Promise<void>(resolve=>{child.once('exit',()=>resolve());child.once('error',()=>resolve())})
  if(child.pid)try{setPriority(child.pid,constants.priority.PRIORITY_BELOW_NORMAL)}catch{/* Already exited. */}
  // The inference child inherits this affinity. Only touch our dedicated local service.
  if(child.pid)try{
    await run(shell,['-NoProfile','-NonInteractive','-Command',
      '$p=Get-Process -Id '+child.pid+' -ErrorAction Stop; if($p.ProcessName -ne "ollama"){exit 1}; '+
      '$mask=$p.ProcessorAffinity.ToInt64(); while (($mask -band ($mask-1)) -ne 0 -and '+
      '((($mask -band ($mask-1)) -band (($mask -band ($mask-1))-1)) -ne 0)) {$mask=$mask -band ($mask-1)}; $p.ProcessorAffinity=[IntPtr]$mask'],
      {windowsHide:true,timeout:5000})
  }catch{stopProcess(child);throw Error('无法限制推理服务的 CPU 占用，已取消启动')}
  return {origin:'http://127.0.0.1:'+port,closed,stop:()=>stopProcess(child)}
}
function room() {
  const sys=process.getSystemMemoryInfo?.()
  return {ram:Math.floor(freemem()/1048576),commit:sys?.swapFree===undefined ? 0 : Math.floor(sys.swapFree/1024)}
}
async function gpuFree(signal: AbortSignal){
  const exe=path.join(process.env.SystemRoot||'C:/Windows','System32/nvidia-smi.exe')
  const result=await run(exe,['--id=0','--query-gpu=memory.free','--format=csv,noheader,nounits'],{windowsHide:true,timeout:5000,signal})
  const value=Number(result.stdout.trim())
  if(!Number.isFinite(value))throw Error('无法核验独立显存')
  return value
}
const defaults={startWorker,room,gpuFree,send:(url:string,options:RequestInit)=>fetch(url,options)}
const options={num_thread:1,num_gpu:99,num_batch:128,num_ctx:4096}
const memoryError='内存余量不足，已暂停本地推理。请稍后重试。'
// The queue owns the whole non-streaming reply, including a slow or broken
// body. Receiving HTTP headers alone is not completion of a model turn.
const replyLimit = 2 * 1024 * 1024
async function bufferedReply(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader()
  if (!reader) throw Error('本地模型没有返回内容')
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    if (signal.aborted) { cancel(); signal.throwIfAborted() }
    if (Number(response.headers.get('content-length')) > replyLimit) {
      cancel()
      throw Error('模型回复过大，已停止接收')
    }
    // Tiny fragments must not retain an unbounded array of backing buffers.
    let bytes = new Uint8Array(0), size = 0
    while (true) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      const end = size + value.byteLength
      if (end > replyLimit) {
        cancel()
        throw Error('模型回复过大，已停止接收')
      }
      if (end > bytes.length) {
        const grown = new Uint8Array(Math.min(replyLimit, Math.max(4096, end, bytes.length * 2)))
        grown.set(bytes)
        bytes = grown
      }
      bytes.set(value, size)
      size = end
    }
    return new Response(bytes.subarray(0, size), {
      status: response.status, headers: { 'Content-Type': 'application/json' }
    })
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

export class ModelSession {
  private worker?:Worker
  private idle?:NodeJS.Timeout
  private monitor?:NodeJS.Timeout
  private active?:AbortController
  private stopping?: Worker
  private readonly lifetime = new AbortController()
  private releasedAt=0
  private readonly waiting = new Set<() => Promise<void>>()
  private draining = false
  constructor(private io=defaults){}

  // A queued cancellation drops its request body immediately. Once started,
  // the operation owns the slot until the response or cleanup has finished.
  private serialize<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      signal?.throwIfAborted()
      const cancel = () => {
        this.waiting.delete(run)
        reject(signal?.reason)
      }
      const run = async () => {
        signal?.removeEventListener('abort', cancel)
        try { resolve(await operation()) } catch (error) { reject(error) }
      }
      signal?.addEventListener('abort', cancel, { once: true })
      this.waiting.add(run)
      if (!this.draining) void this.drain()
    })
  }
  private async drain() {
    this.draining = true
    try {
      for (const run of this.waiting) {
        this.waiting.delete(run)
        await run()
      }
    } finally { this.draining = false }
  }
  private async loaded(origin:string,signal:AbortSignal) {
    const res=await this.io.send(origin+'/api/ps',{signal:timeout(3000,signal),redirect:'error'})
    if(!res.ok)throw Error('无法确认本地模型的显存占用')
    const list=(await res.json() as {models:Loaded[]}).models
    if(!Array.isArray(list))throw Error('本地服务返回了无效的模型状态')
    return list
  }
  private stop(worker: Worker) {
    if (this.stopping === worker) return
    this.stopping = worker
    worker.stop()
  }
  private async closeWorker() {
    const worker=this.worker
    clearTimeout(this.idle);clearInterval(this.monitor)
    if(!worker)return
    this.stop(worker)
    const closed=await Promise.race([worker.closed.then(()=>true),delay(5000,false,{ref:false})])
    if(!closed)throw Error('上一个本地模型尚未退出，已暂停切换')
    this.releasedAt=Date.now()
    if(this.worker===worker)this.worker=undefined
  }
  release(){return this.serialize(()=>this.closeWorker())}
  shutdown(){
    this.lifetime.abort(Error('IDE 正在退出'))
    clearTimeout(this.idle);clearInterval(this.monitor)
    if (this.worker) this.stop(this.worker)
  }
  private async requireEmpty(origin: string, signal: AbortSignal) {
    if ((await this.loaded(origin, signal)).length)
      throw Error('本机 Ollama 还有模型驻留，请等它释放后再试。已避免并行加载。')
  }
  private async ensure(model:string,signal:AbortSignal, publicOrigin:string) {
    const current = this.worker
    if (current && this.stopping !== current) {
      const list = await this.loaded(current.origin, signal)
      signal.throwIfAborted()
      if (this.worker === current && this.stopping !== current && this.valid(list, model)) return current
    }
    if (this.worker) await this.closeWorker()
    // Windows may reclaim the previous runner's committed memory after its process exits.
    // Allow that release to settle, without relaxing the cold-start safety margin.
    const minimum=model===qwenV8?5850:5550
    for(let attempt=0;;attempt++){
      signal.throwIfAborted()
      const {ram,commit}=this.io.room()
      if(ram>=2750 && commit>=minimum)break
      if(attempt>=24 || Date.now()-this.releasedAt>=6500 || ram<2000 || commit<minimum-1200)throw Error(memoryError)
      await delay(250,undefined,{signal})
    }
    await this.requireGpu(signal)
    signal.throwIfAborted()
    const worker = this.worker = await this.io.startWorker(signal)
    worker.closed.then(() => {
      if (this.worker !== worker) return
      this.worker = undefined
      this.releasedAt = Date.now()
      clearTimeout(this.idle)
      clearInterval(this.monitor)
      if (this.stopping === worker) this.stopping = undefined
      else this.active?.abort(Error('本地推理服务已退出'))
    })
    signal.throwIfAborted()
    let low=false
    this.monitor=setInterval(()=>{
      if (this.worker !== worker) return
      const m=this.io.room()
      const pressure=m.ram<1550||m.commit<1450
      if((pressure&&low)||m.ram<1300||m.commit<1150){
        this.active?.abort(Error(memoryError))
        this.stop(worker)
        clearInterval(this.monitor)
      }
      low=pressure
    },250)
    for(let i=0;i<100;i++){
      signal.throwIfAborted()
      if(this.worker!==worker||this.stopping===worker)throw Error('本地推理服务已退出')
      const ready=await this.io.send(worker.origin+'/api/version',{signal:timeout(700,signal),redirect:'error'}).catch(()=>null)
      await ready?.body?.cancel().catch(() => {})
      if(ready?.ok)break
      if(i===99)throw Error('本地推理服务启动超时')
      await delay(220,undefined,{signal})
    }
    const catalog=await this.io.send(worker.origin+'/api/tags',{signal:timeout(3500,signal),redirect:'error'})
    if(!catalog.ok || !(await catalog.json() as {models:{name:string}[]}).models.some(x=>x.name===model))
      throw Error('独立服务没有找到所选本地模型')
    // Another application can claim memory during driver probing or startup.
    await this.requireGpu(signal)
    await this.requireEmpty(publicOrigin, signal)
    signal.throwIfAborted()
    const {ram,commit} = this.io.room()
    if (ram < 2750 || commit < minimum) throw Error(memoryError)
    const load=await this.io.send(worker.origin+'/api/generate',{method:'POST',redirect:'error',signal:timeout(60000,signal),
      headers:{'Content-Type':'application/json'},body:JSON.stringify({model,stream:false,keep_alive:'45s',options})})
    if(!load.ok)throw Error('显卡加载失败，已停止本次推理')
    await load.json()
    if(!this.valid(await this.loaded(worker.origin,signal),model))throw Error('模型未全部加载到独立显卡，已停止本次推理')
    // Loading can take up to a minute. Do not send the prompt if another
    // client has occupied the public service in the meantime.
    await this.requireEmpty(publicOrigin, signal)
    return worker
  }
  private async requireGpu(signal: AbortSignal) {
    signal.throwIfAborted()
    const free = await this.io.gpuFree(signal)
    signal.throwIfAborted()
    if (!Number.isFinite(free) || free < 4350) throw Error('独立显存不足，已暂停推理，不会改用 CPU')
  }
  private valid(rows:Loaded[],model:string) {
    const row = rows[0]
    return rows.length === 1 && row?.name === model && Number.isSafeInteger(row.size) && row.size > 0 &&
      Number.isSafeInteger(row.size_vram) && row.size_vram >= row.size
  }
  request(endpoint:string,init:RequestInit){
    const queued = init.signal ? AbortSignal.any([this.lifetime.signal, init.signal]) : this.lifetime.signal
    return this.serialize(async()=>{
      queued.throwIfAborted()
      const request = JSON.parse(String(init.body))
      const target = new URL(endpoint)
      if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' ||
          !['/api/chat','/api/generate'].includes(target.pathname)) throw Error('只允许本机模型请求')
      clearTimeout(this.idle)
      this.active = new AbortController()
      const signal = timeout(155000, AbortSignal.any([this.active.signal, queued]))
      try {
        if (!isModeModel(request.model)) {
          await this.closeWorker()
          const list = await this.loaded(target.origin, signal)
          if (list.some(m => m.name !== request.model)) throw Error('已有其他本地模型驻留，请等待释放后再试。')
          signal.throwIfAborted()
          // Preserve another client's keep-alive policy for an already loaded model.
          const response = await this.io.send(endpoint, { ...init, signal, redirect:'error',
            body:JSON.stringify({ ...request, stream:false, ...(!list.length ? {keep_alive:0} : {}),
              options:{...request.options, num_thread:1} }) })
          return await bufferedReply(response, signal)
        }
        await this.requireEmpty(target.origin, signal)
        const worker = await this.ensure(request.model, signal, target.origin)
        signal.throwIfAborted()
        const {ram, commit} = this.io.room()
        if (ram < 1550 || commit < 1450) throw Error(memoryError)
        const result = await this.io.send(worker.origin + target.pathname, { ...init, redirect:'error', signal,
          body:JSON.stringify({...request,stream:false,keep_alive:'45s',think:false,options:{...request.options,...options}}) })
        const reply = await bufferedReply(result, signal)
        await this.requireEmpty(target.origin, signal)
        if (!this.valid(await this.loaded(worker.origin,signal),request.model)) throw Error('本次显卡状态已变化，未采用模型输出')
        signal.throwIfAborted()
        this.idle = setTimeout(() => { void this.release().catch(()=>{}) }, 30000)
        this.idle.unref()
        return reply
      }catch(error){
        await this.closeWorker()
        throw signal.aborted ? signal.reason : error
      }finally{this.active=undefined}
    }, queued)
  }
}

// The desktop owns its isolated service. CLI evaluators can supply a separately supervised transport.
let desktop:ModelSession|undefined
export function enableDesktopModels(){if(process.platform==='win32')desktop??=new ModelSession()}
export function modelFetch(url:string,init:RequestInit){return desktop?desktop.request(url,init):fetch(url,init)}
export async function releaseModel(){await desktop?.release()}
export function shutdownModels(){desktop?.shutdown()}
