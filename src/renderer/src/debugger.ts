import * as monaco from 'monaco-editor'
import { $, bus, el, isChordKey, showFeedback, showPanel, state } from './core'
import { activeTab, editor, isDirty, revealLine, saveActive } from './editor'
import type { DebugAction, DebugSnapshot } from '../../shared/types'

const isSource = (file: string): boolean => /\.(c|cc|cpp|cxx)$/i.test(file)
const fileKey = (file: string): string => file.replaceAll('\\', '/').toLowerCase()
const fileName = (file: string): string => file.split(/[\\/]/).pop() ?? file
const isLive = (view: DebugSnapshot | undefined): view is DebugSnapshot =>
  Boolean(view && view.phase !== 'ended' && view.phase !== 'error')

export function initDebugger(): {
  open: () => Promise<void>
  available: () => boolean
  canMark: () => boolean
  toggleAtCursor: () => Promise<void>
} {
  const pane = $('debug-pane')
  const stop = $('debug-stop') as HTMLButtonElement
  const controls = Array.from(pane.querySelectorAll<HTMLButtonElement>('[data-debug-action]'))
  const shortcuts = new Map<string, HTMLButtonElement>()
  const actionKeys: Record<DebugAction, string> = { continue: 'F5', next: 'F10', stepIn: 'F11', stepOut: 'Shift+F11', toCursor: 'Ctrl+F10' }
  for (const button of [...controls, stop]) {
    const key = button === stop ? 'Shift+F5' : actionKeys[button.dataset.debugAction as DebugAction]
    shortcuts.set(key, button)
    button.title = button.textContent?.trim() + ' (' + key + ')'
    button.setAttribute('aria-keyshortcuts', key)
  }
  const diagnostic = $('debug-diagnostic') as HTMLDetailsElement
  const executionLine = editor.createDecorationsCollection()
  const breakpoints = new WeakMap<monaco.editor.ITextModel, string[]>()
  const closedBreakpoints = new Map<string, number[]>()
  let previousValues = new Map<string, string | undefined>()
  let current: DebugSnapshot | undefined
  let pending = false
  const input = $('debug-input') as HTMLInputElement
  const send = $('debug-send') as HTMLButtonElement
  const output = $('debug-output')
  let sending = false
  const watchField = $('watch-expression') as HTMLInputElement
  const watchAdd = $('watch-add') as HTMLButtonElement
  async function changeWatch(action: 'add' | 'remove', expression: string): Promise<void> {
    if (current?.phase !== 'paused' || pending) return
    const id = current.id
    pending = true
    $('watch-feedback').textContent = ''
    render()
    try {
      const watches = await window.ide.debugWatch(id, action, expression)
      if (current.id === id && current.phase === 'paused') {
        current = { ...current, watches }
        if (action === 'add') watchField.value = ''
      }
    } catch (error) {
      $('watch-feedback').textContent = String(error).replace(/^.*?Error invoking remote method '[^']+': (?:Error: )?/, '')
    } finally {
      pending = false
      render()
      if (action === 'add' && current?.id === id && current.phase === 'paused') watchField.focus()
    }
  }
  $('watch-form').addEventListener('submit', event => {
    event.preventDefault()
    if (watchField.value.trim()) void changeWatch('add', watchField.value)
  })

  function appendOutput(text: string): void {
    const follow = output.scrollHeight - output.scrollTop - output.clientHeight < 20
    output.textContent = ((output.textContent ?? '') + text).slice(-128 * 1024)
    if (follow) output.scrollTop = output.scrollHeight
  }
  window.ide.onDebugOutput((id, text) => {
    if (current?.id === id) appendOutput(text)
  })
  $('debug-input-row').addEventListener('submit', async event => {
    event.preventDefault()
    if (!current?.id || send.disabled || sending) return
    const id = current.id, line = input.value
    sending = true
    try {
      const accepted = await window.ide.debugInput(id, line)
      if (current?.id !== id) return
      if (!accepted) showFeedback('调试进程暂未就绪，输入已保留')
      else if (input.value === line) input.value = ''
    } catch (error) { note(error) }
    finally { sending = false }
  })

  const canMark = (): boolean => isSource(activeTab()?.path ?? '')
  const available = (): boolean => isLive(current) || canMark()
  const note = (error: unknown): void =>
    showFeedback((error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': Error: /, ''))

  function marks(model: monaco.editor.ITextModel): Array<{ id: string; line: number }> {
    return (breakpoints.get(model) ?? []).flatMap((id) => {
      const range = model.getDecorationRange(id)
      return range ? [{ id, line: range.startLineNumber }] : []
    })
  }

  function breakpointDecoration(model: monaco.editor.ITextModel, line: number): monaco.editor.IModelDeltaDecoration {
    return {
      range: new monaco.Range(line, 1, line, model.getLineMaxColumn(line)),
      options: {
        glyphMarginClassName: 'debug-breakpoint',
        glyphMarginHoverMessage: { value: '点击移除断点 · F9' },
        stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges
      }
    }
  }

  function syncEditor(): void {
    const tab = activeTab()
    const file = tab?.path ?? ''
    if (tab && isSource(file) && !breakpoints.has(tab.model)) {
      const { model } = tab
      const key = fileKey(file)
      const lines = (closedBreakpoints.get(key) ?? []).filter(line => line <= model.getLineCount())
      closedBreakpoints.delete(key)
      breakpoints.set(model, model.deltaDecorations([], lines.map(line => breakpointDecoration(model, line))))
      model.onWillDispose(() => {
        const remaining = marks(model).map(mark => mark.line)
        if (remaining.length) closedBreakpoints.set(key, remaining)
      })
    }
    const locked = isLive(current) && fileKey(current.file) === fileKey(file)
    const cursorButton = shortcuts.get('Ctrl+F10')!
    cursorButton.disabled = !locked || current?.phase !== 'paused' || pending
    editor.updateOptions({ glyphMargin: isSource(file), readOnly: locked })
    const location = current?.location
    if (location && fileKey(location.file) === fileKey(file)) {
      executionLine.set([{
        range: new monaco.Range(location.line, 1, location.line, 1),
        options: { isWholeLine: true, className: 'debug-execution-line' }
      }])
    } else executionLine.clear()
  }

  function render(): void {
    const view = current
    if (!view) return
    $('debug-status').textContent = view.message
    $('debug-status').dataset.phase = view.phase
    input.disabled = send.disabled = !view.id || (view.phase !== 'running' && view.phase !== 'paused')
    const location = view.location
    $('debug-location').textContent = location
      ? fileName(location.file) + ':' + location.line + (location.functionName ? ' · ' + location.functionName : '')
      : fileName(view.file)
    $('debug-location').title = location?.file ?? view.file
    for (const button of controls) button.disabled = view.phase !== 'paused' || pending
    stop.disabled = !isLive(view) || !view.id || view.phase === 'stopping'
    watchField.disabled = watchAdd.disabled = view.phase !== 'paused' || pending
    $('watch-list').replaceChildren(...view.watches.map(watch => {
      const row = el('li')
      const unavailable = view.phase === 'paused' && watch.error
      const value = el('span', '', view.phase !== 'paused' ? '—' : unavailable ? '不可用' : watch.value ?? '—')
      const previous = previousValues.get(watch.expression)
      if (unavailable) value.title = unavailable
      else if (view.phase === 'paused' && previous !== undefined && watch.value !== undefined && previous !== watch.value) {
        value.className = 'watch-changed'
        value.title = '上次暂停时为 ' + previous
        value.setAttribute('aria-label', value.textContent + '，' + value.title)
      }
      const remove = el('button', 'mini-btn', '×') as HTMLButtonElement
      remove.type = 'button'
      remove.setAttribute('aria-label', '移除监视 ' + watch.expression)
      remove.disabled = watchAdd.disabled
      remove.onclick = () => void changeWatch('remove', watch.expression)
      row.append(el('code', '', watch.expression), value, remove)
      return row
    }))
    $('debug-empty').textContent = view.variables.length ? '' : view.phase === 'paused' ? '当前没有可显示的变量' : '程序暂停后显示变量'
    $('debug-values').replaceChildren(...view.variables.map((item) => {
      const row = el('div', 'debug-variable')
      const name = el('dt', '', item.name)
      if (item.argument) name.title = '函数参数'
      row.append(name, el('dd', '', item.value || '—'))
      return row
    }))
    diagnostic.hidden = !view.details
    diagnostic.open = Boolean(view.details && view.phase === 'error')
    $('debug-detail').textContent = view.details ?? ''
    syncEditor()
  }

  function jump(view: DebugSnapshot): void {
    const location = view.location
    if (!location || pane.hidden) return
    const target = fileKey(location.file)
    const source = fileKey(view.file)
    const project = fileKey(state.folder ?? '').replace(/\/+$/, '')
    const directory = source.slice(0, source.lastIndexOf('/') + 1)
    if (target !== source && !target.startsWith(directory) && !(project && target.startsWith(project + '/'))) return
    const currentFile = activeTab()?.path
    const file = target === source ? view.file : currentFile && fileKey(currentFile) === target ? currentFile : location.file
    void revealLine(file, location.line).then(() => syncEditor()).catch(note)
  }

  async function toggleBreakpoint(line: number): Promise<void> {
    const tab = activeTab()
    if (!tab || !isSource(tab.path) || pending || line < 1 || line > tab.model.getLineCount()) return
    const model = tab.model
    const existing = marks(model)
    const onLine = existing.filter((mark) => mark.line === line)
    const adding = onLine.length === 0
    if (adding && existing.length >= 100) {
      showFeedback('单个文件最多设置 100 个断点')
      return
    }
    if (isLive(current) && fileKey(current.file) === fileKey(tab.path)) {
      if (current.phase !== 'paused') {
        showFeedback('调试暂停时可更改断点')
        return
      }
      pending = true
      render()
      try { await window.ide.debugBreakpoint(current.id, line, adding) }
      finally { pending = false; render() }
    }
    if (model.isDisposed()) return
    const newIds = model.deltaDecorations(onLine.map(mark => mark.id), adding ? [breakpointDecoration(model, line)] : [])
    breakpoints.set(model, [...existing.filter(mark => mark.line !== line).map(mark => mark.id), ...newIds])
  }

  const toggleAtCursor = async (): Promise<void> => {
    const line = editor.getPosition()?.lineNumber
    if (line) await toggleBreakpoint(line)
  }
  editor.onMouseDown((event) => {
    if (event.event.leftButton && event.target.type === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN) {
      const line = event.target.position?.lineNumber
      if (line) void toggleBreakpoint(line).catch(note)
    }
  })
  window.addEventListener('keydown', (event) => {
    if (!$('work-surface').hidden) return
    if (event.defaultPrevented || isChordKey(event) || event.isComposing || (event.ctrlKey && event.key !== 'F10') || event.metaKey ||
      event.altKey || document.querySelector('dialog[open]')) return
    if (event.key === 'F9' && !event.shiftKey && canMark()) {
      event.preventDefault()
      if (!event.repeat) void toggleAtCursor().catch(note)
      return
    }
    if (!isLive(current)) return
    const button = shortcuts.get((event.ctrlKey ? 'Ctrl+' : '') + (event.shiftKey ? 'Shift+' : '') + event.key)
    if (!button) return
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat && !button.disabled) button.click()
  }, true)

  bus.on('tab:active', syncEditor)
  bus.on('tabs:changed', () => { if (!activeTab()) syncEditor() })
  window.ide.onDebugState((view) => {
    if (!current || (current.id !== view.id && (current.id !== 0 || current.file !== view.file))) return
    if (current.phase === 'paused' && view.phase === 'running') {
      previousValues = new Map(current.watches.map(w => [w.expression, w.value]))
    }
    current = view
    render()
    if (view.phase === 'paused') jump(view)
  })

  $('debug-hide').addEventListener('click', () => {
    pane.hidden = true
    editor.focus()
  })
  stop.addEventListener('click', () => {
    if (isLive(current) && current.id) void window.ide.debugStop(current.id).catch(note)
  })
  for (const button of controls) {
    button.addEventListener('click', () => {
      if (current?.phase !== 'paused' || pending) return
      pending = true
      render()
      void window.ide.debugAction(current.id, button.dataset.debugAction as DebugAction, editor.getPosition()?.lineNumber).catch(note).finally(() => {
        pending = false
        render()
      })
    })
  }

  async function open(): Promise<void> {
    if (!isLive(current) && !canMark()) return
    $('debug-console-tab').hidden = false
    $('console-wrap').classList.remove('collapsed')
    showPanel('debug')
    if (isLive(current)) {
      pane.hidden = false
      jump(current)
      return
    }
    const tab = activeTab()
    if (!tab || !isSource(tab.path)) return
    const lines = marks(tab.model).map(mark => mark.line)
    output.textContent = ''
    input.value = ''
    pane.hidden = false
    previousValues.clear()
    watchField.value = ''
    $('watch-feedback').textContent = ''
    current = { id: 0, file: tab.path, phase: 'building', message: '正在保存并构建调试版本…', variables: [], watches: [] }
    render()
    try {
      if (isDirty(tab)) await saveActive()
      const id = await window.ide.debugStart(tab.path, lines)
      if (current.id === 0) current = { ...current, id }
      render()
    } catch (error) {
      current = { ...current, phase: 'error', message: '无法开始调试', details: (error instanceof Error ? error.message : String(error)) }
      render()
    }
  }

  return { open, available, canMark, toggleAtCursor }
}
