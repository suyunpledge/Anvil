import { $, bus, el, showFeedback, showPanel, setStatus } from './core'
import { saveActive, isDirty, activeTab, openFile, revealLine } from './editor'
import { beginRun, runStderr } from './problems'
import { languageKind, languageNames } from '../../shared/languages'
import type { CompilerInfo, OutChunk, ExitInfo, RunCase } from '../../shared/types'

// —— 一键运行 + 输出控制台 + 报错跳行 ——

let runSid: number | null = null
let startingRun = false
let checking: { file: string; sample: RunCase; diagnostics: string } | undefined

const GCC_RE = /^(.+?):(\d+):(\d+):\s*(error|warning|note|fatal error):\s*(.+)$/gm

function out(text: string, cls?: string): void {
  const box = $('console-out')
  if (box.querySelector('.hint')) box.innerHTML = ''
  const line = el('div', cls, text)
  box.append(line)
  while (box.childElementCount > 500) box.firstElementChild?.remove()
  box.scrollTop = box.scrollHeight
}

function clearOut(): void {
  $('console-out').innerHTML = ''
}

function setRunning(on: boolean, sid?: number): void {
  runSid = on && sid !== undefined ? sid : null
  const btnRun = $('btn-run') as HTMLButtonElement
  const btnStop = $('btn-stop') as HTMLButtonElement
  btnRun.disabled = on
  btnStop.disabled = !on
  document.body.classList.toggle('running', on)
  if (on) setStatus('正在运行 ' + (activeTab()?.path.split(/[\\/]/).pop() ?? '') + '…', 0, 'busy')
  $('console-state').textContent = on ? '运行中…' : ''
  $('console-wrap').classList.remove('collapsed')
  showPanel('out')
}

export async function initRun(): Promise<void> {
  const status = $('st-compiler') as HTMLButtonElement
  async function checkEnvironment(showDetails: boolean): Promise<void> {
    status.disabled = true
    try {
      const tools = await window.ide.detectCompilers()
      const kinds = Object.keys(languageNames) as CompilerInfo['kind'][]
      const details = kinds.map(kind => {
        const tool = tools.find(candidate => candidate.kind === kind)
        return languageNames[kind] + '  ' + (tool ? tool.version + '  ' + tool.path : '未找到运行环境')
      }).join('\n')
      status.textContent = `运行环境 ${tools.length}/${kinds.length} 就绪`
      status.title = '点击重新检查\n' + details
      if (showDetails) {
        $('console-wrap').classList.remove('collapsed')
        showPanel('out')
        out(details, 'co-dim')
      }
    } catch (error) {
      status.textContent = '重新检查运行环境'
      status.title = String(error)
    } finally { status.disabled = false }
  }
  status.onclick = () => void checkEnvironment(true)
  void checkEnvironment(false)

  const dialog = $('verify-dialog') as HTMLDialogElement
  const sampleInput = $('verify-input') as HTMLTextAreaElement
  const expected = $('verify-expected') as HTMLTextAreaElement
  const samples = new WeakMap<NonNullable<ReturnType<typeof activeTab>>['model'], RunCase>()
  let selected: ReturnType<typeof activeTab>
  bus.on('run:verify', () => {
    if (startingRun || runSid !== null) { showFeedback('请先停止当前运行'); return }
    selected = activeTab()
    if (!selected || !languageKind(selected.path)) { showFeedback('请打开支持运行的源文件'); return }
    const sample = samples.get(selected.model)
    sampleInput.value = sample?.input ?? ''
    expected.value = sample?.expected ?? ''
    dialog.returnValue = ''
    dialog.showModal()
  })
  $('verify-cancel').onclick = () => dialog.close()
  // Submit synchronously: a queued dialog close can otherwise expose a previous verdict
  // or read input from a dialog that has already been reopened.
  dialog.querySelector('form')!.addEventListener('submit', event => {
    event.preventDefault()
    if (!dialog.open) return
    const sample = { input: sampleInput.value, expected: expected.value }
    dialog.close('run')
    if (!selected || activeTab() !== selected || startingRun || runSid !== null) return
    samples.set(selected.model, sample)
    void launch(sample)
  })
  $('btn-run').addEventListener('click', () => void launch())
  async function launch(sample?: RunCase, file?: string): Promise<void> {
    if (startingRun || runSid !== null) return
    startingRun = true
    const button = $('btn-run') as HTMLButtonElement
    button.disabled = true
    try {
      if (file) await openFile(file)
      await doRun(sample)
    }
    catch (error) {
      $('console-wrap').classList.remove('collapsed')
      out('[启动失败] ' + String(error), 'co-err')
    } finally {
      startingRun = false
      button.disabled = runSid !== null
    }
  }
  $('btn-stop').addEventListener('click', () => {
    if (runSid !== null) void window.ide.killRun(runSid)
  })
  $('console-clear').addEventListener('click', clearOut)
  $('console-toggle').addEventListener('click', () => {
    $('console-wrap').classList.toggle('collapsed')
    // 展开/收起后重新聚焦输入框，避免焦点滞留在别处
    const input = $('console-input') as HTMLInputElement
    if (!$('console-wrap').classList.contains('collapsed')) input.focus()
  })
  // 点击输出区域任意位置 → 聚焦输入框（新手友好：不用猜哪里能打字）
  $('console-out').addEventListener('click', () => {
    if (runSid !== null) ($('console-input') as HTMLInputElement).focus()
  })

  let sending = false
  const send = async (): Promise<void> => {
    const input = $('console-input') as HTMLInputElement
    const v = input.value
    if (runSid === null || sending || checking) return
    if (!v && document.activeElement !== input) return
    const sid = runSid
    sending = true
    try {
      const accepted = await window.ide.sendInput(sid, v)
      if (sid !== runSid) return
      if (!accepted) { showFeedback('程序尚未接收输入，内容已保留'); return }
      out(v, 'co-dim')
      if (input.value === v) input.value = ''
    } catch (error) { showFeedback(String(error)) }
    finally { sending = false }
  }
  $('console-send').addEventListener('click', send)
  $('console-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && !e.repeat) void send()
  })

  window.ide.onRunOut((chunk: OutChunk) => {
    if (runSid !== null && !('code' in chunk) && chunk.sid === runSid) {
      const c = chunk as { text: string; stream: string }
      if (c.stream === 'stderr') {
        runStderr(c.text)
        if (checking) checking.diagnostics = (checking.diagnostics + c.text).slice(-1500)
      }
      if (c.stream === 'stderr' && /:\d+:\d+:\s*(fatal )?(error|warning):/.test(c.text)) {
        renderCompilerErrors(c.text)
      } else {
        out(c.text, c.stream === 'stderr' ? 'co-err' : undefined)
      }
    }
  })
  window.ide.onRunExit((info: ExitInfo) => {
    if (runSid !== null && info.sid === runSid) {
      out(
        info.code === 0 ? '\n[程序正常结束，退出码 0]' : `\n[程序结束，退出码 ${info.code ?? '被终止'}]`,
        info.code === 0 ? 'co-ok' : 'co-dim'
      )
      setRunning(false)
      ;($('console-input') as HTMLInputElement).disabled = false
      ;($('console-send') as HTMLButtonElement).disabled = false
      const context = checking
      checking = undefined
      if (info.verdict && context) {
        const { passed, message } = info.verdict
        const title = passed ? '验证通过' : '验证失败'
        out(title + ' · ' + message, passed ? 'co-ok' : 'co-err')
        setStatus(title, 9000, passed ? 'ok' : 'error')
        const retry = el('button', 'mini-btn', '重跑此用例') as HTMLButtonElement
        retry.title = '使用当前代码验证 ' + context.file
        retry.onclick = () => void launch(context.sample, context.file)
        $('console-out').append(retry)
        retry.scrollIntoView({ block: 'nearest' })
        if (!passed) {
          const button = el('button', 'mini-btn', '交给 AI 排查') as HTMLButtonElement
          const snippet = (text: string) => text.length > 1000 ? text.slice(0, 1000) + '…' : text
          const report = ['请分析这次验证失败的原因。', '文件 ' + context.file, '标准输入', snippet(context.sample.input),
            '预期标准输出', snippet(context.sample.expected), message, '退出码 ' + (info.code ?? '无'), context.diagnostics].join('\n')
          button.onclick = () => bus.emit('ai:diagnose', report)
          $('console-out').append(button)
          button.scrollIntoView({block: 'nearest'})
        }
        return
      }
      if (info.code === 0) setStatus('运行完成', 6000, 'ok')
      else setStatus(`运行结束（退出码 ${info.code ?? '被终止'}）——有报错可看「问题」面板`, 9000, 'error')
    }
  })
  window.ide.onRunNoCompiler(({ need }) => {
    const hint: Record<string, string> = {
      gcc: 'C 编译器不可用。请检查安装目录中的工具链或本机 GCC。',
      'g++': 'C++ 编译器不可用。请检查安装目录中的工具链或本机 G++。',
      python: '没有找到可用的 Python（含项目 .venv）。请安装 Python 3 或修复项目虚拟环境后重试。',
      node: '没有找到 Node.js。',
      typescript: '需要 Node.js 和 IDE 配套的 tsx。',
      kotlin: '需要完整 JDK 和 Kotlin/JVM 编译器。',
      java: '没有找到完整 JDK（需要同目录的 javac 与 java）。请安装 JDK 后重试。'
    }
    out(`[无法运行] ${hint[need] ?? '没有可用的编译器/解释器'}`, 'co-err')
  })
}

async function doRun(sample?: RunCase): Promise<void> {
  const tab = activeTab()
  showPanel('out')
  if (!tab) {
    out('[请先打开一个文件再运行]', 'co-dim')
    $('console-wrap').classList.remove('collapsed')
    return
  }
  const ext = tab.path.split('.').pop()?.toLowerCase() ?? ''
  if (!languageKind(tab.path)) {
    out(`[暂不支持运行 .${ext} 文件，支持 C / C++ / Python / Java / Kotlin / JavaScript / TypeScript]`, 'co-dim')
    $('console-wrap').classList.remove('collapsed')
    return
  }
  clearOut()
  out(`—— ${sample ? '验证' : '运行'} ${tab.path.split(/[\\/]/).pop()} ——`, 'co-dim')
  const saved = isDirty(tab) ? await saveActive() : tab.path
  if (!saved) return
  beginRun(saved)
  const r = await window.ide.startRun(saved, sample)
  if (r.compiler) {
    out(
      r.compiler.kind === 'java'
        ? `使用 JDK：${r.compiler.version}`
        : `使用 ${r.compiler.kind === 'g++' || r.compiler.kind === 'gcc' ? 'GCC' : r.compiler.kind}：${r.compiler.version}`,
      'co-dim'
    )
    checking = sample ? { file: saved, sample, diagnostics: '' } : undefined
    ;($('console-input') as HTMLInputElement).disabled = !!sample
    ;($('console-send') as HTMLButtonElement).disabled = !!sample
    setRunning(true, r.sid)
  } else {
    out(`[无法运行] ${r.reason ?? '没有可用的编译器/解释器'}`, 'co-err')
  }
}

// 把 stderr 文本解析成可点击的错误行
export function renderCompilerErrors(text: string): void {
  const box = $('console-out')
  GCC_RE.lastIndex = 0
  let m: RegExpExecArray | null
  let offset = 0
  while ((m = GCC_RE.exec(text)) !== null) {
    if (m.index > offset) out(text.slice(offset, m.index), 'co-err')
    offset = GCC_RE.lastIndex
    const [, file, line, col, level, msg] = m
    const row = el('div', 'co-err')
    const link = el('span', 'err-link', `${file.split(/[\\/]/).pop()}:${line}:${col}`)
    link.addEventListener('click', () => {
      void revealLine(file, Number(line), Number(col)).catch((error) => out(String(error), 'co-err'))
    })
    row.append(link, document.createTextNode(` ${level}: ${msg}`))
    box.append(row)
    while (box.childElementCount > 500) box.firstElementChild?.remove()
  }
  if (offset < text.length) out(text.slice(offset), 'co-err')
  box.scrollTop = box.scrollHeight
}
