import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { stopProcess } from './process-host'

let owned: ChildProcess | null = null
let starting: { pending: Promise<void>; signal?: AbortSignal } | undefined
let closing = false

// Use the installed local runtime when Windows reserves Ollama's default port.
// The IDE owns only the child it starts. Existing servers keep their lifecycle.
async function launch(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) throw new Error('请启动本机 Ollama 后刷新模型')
  if (owned && owned.exitCode === null && owned.signalCode === null) throw new Error('本机 Ollama 正忙，请稍后刷新模型')
  const exe = path.join(process.env.LOCALAPPDATA, 'Programs/Ollama/ollama.exe')
  try { await access(exe) } catch { throw new Error('找不到 Ollama，请启动本机服务后刷新模型') }
  signal?.throwIfAborted()
  const env = { ...process.env, OLLAMA_HOST: '127.0.0.1:12434' } as NodeJS.ProcessEnv
  if (!env.OLLAMA_MODELS) {
    const shell = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
    const result = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command',
      "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Environment]::GetEnvironmentVariable('OLLAMA_MODELS','User')"],
      { windowsHide: true, timeout: 4000, encoding: 'utf8', signal }).catch(() => null)
    if (result?.stdout.trim()) env.OLLAMA_MODELS = result.stdout.trim()
  }
  signal?.throwIfAborted()
  if (closing) throw new Error('IDE 正在退出')
  // Once published, this service may already have other clients. Its lifetime
  // belongs to the IDE, not to the request that triggered discovery.
  const child = spawn(exe, ['serve'], { env, windowsHide: true, stdio: 'ignore' })
  owned = child
  let failure = ''
  child.once('error', error => { failure = error.message })
  child.once('close', () => { if (owned === child) owned = null })
  for (let i = 0; i < 32 && !closing; i++) {
    await delay(250)
    try {
      const res = await fetch('http://127.0.0.1:12434/api/version', { redirect: 'error', signal: AbortSignal.timeout(500) })
      if (res.ok && typeof (await res.json() as {version?: string}).version === 'string') return
    } catch { /* The listener is still starting. */ }
    if (failure || child.exitCode !== null) break
  }
  stopProcess(child)
  throw new Error('本机 Ollama 启动失败，请检查 12434 端口后刷新模型' + (failure ? ' · ' + failure : ''))
}

export async function startLocalOllama(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (starting) {
    const current = starting
    try { return await current.pending } catch (error) {
      if (!current.signal?.aborted) throw error
      return startLocalOllama(signal)
    }
  }
  const pending = launch(signal).finally(() => { starting = undefined })
  starting = { pending, signal }
  return pending
}
export function stopLocalOllama(): void {
  closing = true
  stopProcess(owned)
}
