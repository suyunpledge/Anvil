import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { app } from 'electron'
import type { CompilerInfo, OutChunk, ExitInfo, RunStartResult, RunCase } from '../shared/types'
import { stopProcess } from './process-host'
import { sourceEncoding } from './fs-service'
import { nativeSteps, stdioBridge, type CompileStep } from './native-build'
import { compareOutput } from './run-verdict'
import { OutputBuffer } from './output-buffer'
import { kotlinArgs, languageKind, resolveCompiler, toolEnvironment, shutdownToolchains } from './toolchains'
export { detectCompilers, compilerFor } from './toolchains'

type Emit = (chunk: OutChunk | ExitInfo) => void
interface Session { proc: ChildProcess | null; cancelled: boolean; phase: 'preparing' | 'compile' | 'run' }
const sessions = new Map<number, Session>()
let nextSid = 1
let stopping = false

export function javaPackage(source: string): string {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ' ')
  const match = code.match(/\bpackage\s+([\p{L}_$][\p{L}\p{N}_$]*(?:\s*\.\s*[\p{L}_$][\p{L}\p{N}_$]*)*)\s*;/u)
  return match ? match[1].replace(/\s/g, '') : ''
}

export async function startRun(file: string, emit: Emit,
  onCompilerMissing: (need: CompilerInfo['kind']) => void, sample?: RunCase): Promise<RunStartResult> {
  const sid = nextSid++
  const kind = languageKind(file)
  const failure = (reason: string): RunStartResult => ({ sid, compiler: null, compileNeeded: false, reason })
  if (sample !== undefined && (!sample || typeof sample.input !== 'string' || typeof sample.expected !== 'string' ||
      sample.input.length > 65536 || sample.expected.length > 65536)) return failure('用例的输入和预期输出各限 65536 个字符')
  if (!kind) return failure('支持 C / C++ / Python / Java / Kotlin / JavaScript / TypeScript 源文件')
  file = path.resolve(file)
  let compiler: CompilerInfo | null
  let env: NodeJS.ProcessEnv
  try {
    if (!(await fs.stat(file)).isFile()) return failure('运行目标不是文件')
    compiler = await resolveCompiler(file)
    if (!compiler) { onCompilerMissing(kind); return failure('未找到工具链：' + kind) }
    env = await toolEnvironment(path.dirname(file), compiler)
  } catch (error) { return failure(String(error)) }
  if (stopping) return failure('IDE 正在退出')

  const session: Session = { proc: null, cancelled: false, phase: 'preparing' }
  sessions.set(sid, session)
  const output = new OutputBuffer((stream, text) => emit({ sid, stream, text }))
  let finished = false, buildDir: string | null = null
  let captured = '', verificationError = '', capturedSize = 0
  let runtimeTimer: ReturnType<typeof setTimeout> | undefined
  const finish = (code: number | null, signal?: string) => {
    if (finished) return
    finished = true
    output.flush()
    sessions.delete(sid)
    clearTimeout(runtimeTimer)
    if (sample) {
      const reason = verificationError || (session.cancelled ? '已停止验证' : signal === 'TIMEOUT' ? '编译超时' :
        session.phase !== 'run' ? '程序未启动，请查看构建诊断' : signal ? '程序被终止（' + signal + '）' :
        code !== 0 ? '程序退出码 ' + code : '')
      const verdict = reason ? { passed: false, message: reason } : compareOutput(sample.expected, captured)
      emit({ sid, code, signal, verdict })
    } else emit({ sid, code, signal })
    if (buildDir) {
      const root = path.resolve(path.dirname(file), '.anvilide')
      const target = path.resolve(buildDir)
      if (path.dirname(target) === root && path.basename(target).startsWith('run-')) {
        void fs.rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
      }
    }
  }
  const run = (cmd: string, args: string[]) => {
    if (session.cancelled || stopping) { finish(null, 'SIGTERM'); return }
    session.phase = 'run'
    const proc = spawn(cmd, args, { cwd: path.dirname(file), windowsHide: true,
      shell: false, stdio: ['pipe', 'pipe', 'pipe'], env })
    session.proc = proc
    const stdout = new StringDecoder('utf8'), stderr = new StringDecoder('utf8')
    let errorTail = ''
    const programOut = (stream: 'stdout' | 'stderr', text: string): void => {
      if (verificationError) return
      if (sample) {
        capturedSize += text.length
        if (capturedSize > 131072) {
          verificationError = '程序输出超过 131072 个字符，已停止验证'
          stopProcess(proc)
          return
        }
        if (stream === 'stdout') captured += text
      }
      output.write(stream, text)
    }
    proc.stdout?.on('data', data => programOut('stdout', stdout.write(data)))
    proc.stderr?.on('data', data => {
      const text = stderr.write(data)
      errorTail = (errorTail + text).slice(-65536)
      programOut('stderr', text)
    })
    proc.stdin?.on('error', () => {})
    if (sample) {
      proc.stdin?.end(sample.input)
      runtimeTimer = setTimeout(() => {
        verificationError = '程序运行超过 15 秒，已停止验证'
        stopProcess(proc)
      }, 15000)
    }
    proc.on('error', error => output.write('stderr', `[启动失败] ${String(error)}\n`))
    proc.on('close', (code, signal) => {
      programOut('stdout', stdout.end()); programOut('stderr', stderr.end())
      output.flush()
      if (code && compiler.kind === 'python') {
        const frames = [...errorTail.matchAll(/File "([^"]+)", line (\d+)/g)]
        const frame = frames[frames.length - 1]
        const message = errorTail.trim().split(/\r?\n/).pop()
        if (frame && message) output.write('stderr', `${frame[1]}:${frame[2]}:1: error: ${message}\n`)
      }
      finish(code, signal || undefined)
    })
  }
  const compile = (steps: CompileStep[], launch: () => void) => {
    session.phase = 'compile'
    const requested = Number(process.env.ANVIL_COMPILE_TIMEOUT_MS || 60000)
    const timeout = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 600000) : 60000
    const deadline = Date.now() + timeout
    const advance = (step?: CompileStep): void => {
      if (finished) return
      if (session.cancelled || stopping) { finish(null, 'SIGTERM'); return }
      if (!step) { output.write('stdout', '[编译成功，开始运行]\n'); launch(); return }
      const remaining = deadline - Date.now()
      if (remaining <= 0) { output.write('stderr', '[编译超时]\n'); finish(null, 'TIMEOUT'); return }
      const unavailable = (error: unknown) => {
        if (session.cancelled || stopping) { finish(null, 'SIGTERM'); return }
        if (step.fallback) {
          output.write('stderr', '[编译缓存不可用，已切换到直接编译]\n')
          advance(step.fallback)
        } else {
          output.write('stderr', `[编译器启动失败] ${String(error)}\n`)
          finish(-1)
        }
      }
      let proc: ChildProcess
      try {
        proc = spawn(step.cmd, step.args, { cwd: path.dirname(file), windowsHide: true,
          shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: step.env ?? env })
      } catch (error) { unavailable(error); return }
      session.proc = proc
      const stdout = new StringDecoder('utf8'), stderr = new StringDecoder('utf8')
      let diagnostics = '', truncated = false, timedOut = false
      const capture = (text: string) => {
        if (diagnostics.length + text.length > 1024 * 1024) truncated = true
        diagnostics = (diagnostics + text).slice(-1024 * 1024)
      }
      proc.stdout?.on('data', data => capture(stdout.write(data)))
      proc.stderr?.on('data', data => capture(stderr.write(data)))
      const timer = setTimeout(() => {
        timedOut = true
        output.write('stderr', `[编译超时] 已超过 ${timeout / 1000} 秒，正在停止编译进程。\n`)
        stopProcess(proc)
      }, remaining)
      proc.once('error', error => {
        clearTimeout(timer)
        if (!finished && proc === session.proc && !timedOut) unavailable(error)
      })
      proc.once('close', code => {
        clearTimeout(timer)
        if (finished || session.proc !== proc) return
        capture(stdout.end() + stderr.end())
        if (session.cancelled || stopping || timedOut) { finish(null, timedOut ? 'TIMEOUT' : 'SIGTERM'); return }
        // Retry only a cache infrastructure failure. Compiler errors must never trigger a second build.
        if (code !== 0 && step.fallback && /^ccache(?:\.exe)?: error:/im.test(diagnostics)) { unavailable(diagnostics); return }
        if (truncated) output.write('stderr', '[诊断输出超过 1 MiB，仅保留末尾]\n')
        if (compiler.kind === 'java') diagnostics = diagnostics.replace(/^(.*\.java):(\d+): (error|warning):/gm, '$1:$2:1: $3:')
        if (diagnostics) output.write('stderr', diagnostics)
        output.flush()
        if (code === 0) advance(steps.shift())
        else { if (!diagnostics) output.write('stderr', '[编译失败，编译器未返回诊断]\n'); finish(code) }
      })
    }
    advance(steps.shift())
  }
  const prepare = async () => {
    try {
      if (session.cancelled || stopping) { finish(null, 'SIGTERM'); return }
      if (compiler.kind === 'python') { run(compiler.path, ['-u', '-X', 'utf8', file]); return }
      if (compiler.kind === 'node') { run(compiler.path, ['--enable-source-maps', file]); return }
      if (compiler.kind === 'typescript') {
        run(compiler.runtimePath!, [compiler.path, file])
        return
      }
      if (compiler.kind === 'kotlin' && path.extname(file).toLowerCase() === '.kts') {
        run(compiler.runtimePath!, [...kotlinArgs(compiler.path), '-script', file])
        return
      }
      const root = path.join(path.dirname(file), '.anvilide')
      await fs.mkdir(root, { recursive: true })
      buildDir = await fs.mkdtemp(path.join(root, 'run-'))
      if (compiler.kind === 'kotlin') {
        const jar = path.join(buildDir, 'program.jar')
        const java = compiler.runtimePath!
        compile([{ cmd: java, args: [...kotlinArgs(compiler.path), file, '-include-runtime', '-d', jar] }], () =>
          run(java, ['-Dfile.encoding=UTF-8', '-Dstdout.encoding=UTF-8', '-Dstderr.encoding=UTF-8', '-jar', jar]))
      } else if (compiler.kind === 'java') {
        if (!compiler.runtimePath) throw new Error('需要包含 java 与 javac 的完整 JDK')
        const pkg = javaPackage(await fs.readFile(file, 'utf8'))
        const mainClass = [pkg, path.basename(file, path.extname(file))].filter(Boolean).join('.')
        let sourceRoot = path.dirname(file)
        const segments = pkg.split('.').filter(Boolean)
        let candidate = sourceRoot
        for (const segment of [...segments].reverse()) {
          if (path.basename(candidate) !== segment) { candidate = sourceRoot; break }
          candidate = path.dirname(candidate)
        }
        sourceRoot = candidate
        compile([{ cmd: compiler.path, args: ['-encoding', 'UTF-8', '-g', '-Xlint:all', '-J-Duser.language=en', '-J-Duser.country=US',
          '-d', buildDir, '-sourcepath', sourceRoot, '-classpath', sourceRoot, file] }],
        () => run(compiler.runtimePath!, ['-Dfile.encoding=UTF-8', '-Dstdout.encoding=UTF-8', '-Dstderr.encoding=UTF-8',
          '-classpath', buildDir + path.delimiter + sourceRoot, mainClass]))
      } else {
        const exe = path.join(buildDir, process.platform === 'win32' ? 'program.exe' : 'program')
        const bridge = await stdioBridge(compiler, 'run', buildDir)
        const charset = (await sourceEncoding(file)) === 'gbk' ? 'GBK' : 'UTF-8'
        compile(nativeSteps(compiler, file, charset, bridge, exe, env), () => run(exe, []))
      }
    } catch (error) { output.write('stderr', `[运行准备失败] ${String(error)}\n`); finish(-1) }
  }
  // 先返回会话 ID，让 IPC 响应先于短程序的输出进入消息队列。
  setImmediate(() => { void prepare() })
  return { sid, compiler, compileNeeded: ['gcc', 'g++', 'java'].includes(compiler.kind) || (compiler.kind === 'kotlin' && path.extname(file).toLowerCase() === '.kt') }
}

export function sendInput(sid: number, line: string): boolean {
  const session = sessions.get(sid)
  if (!session || session.phase !== 'run' || session.cancelled || !session.proc?.stdin?.writable) return false
  session.proc.stdin.write(line.endsWith('\n') ? line : line + '\n')
  return true
}
export function killRun(sid: number): boolean {
  const session = sessions.get(sid)
  if (!session) return false
  session.cancelled = true; stopProcess(session.proc); return true
}
export function activeSessions(): number[] { return [...sessions.keys()] }
export function shutdownAll(): void {
  stopping = true; shutdownToolchains()
  for (const sid of sessions.keys()) killRun(sid)
}
export function buildRoot(): string { return path.join(app.getPath('userData'), 'build') }
