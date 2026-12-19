import * as monaco from 'monaco-editor'
import { $, bus, state, showFeedback, isChordKey, type PanelName } from './core'
import { activeTab, allTabs, closeTab, closeTabs, cycleTab, editor, hasUnsavedTabs, isDirty, openFile, saveAll } from './editor'
import { initMenubar, showMenu, type MenuItem } from './menu'
import { newEntry } from './explorer'
import { settings, toggleSetting, zoom } from './settings'
import { editorAction, openSearchView } from './toolbox'
import { showShortcuts, showAbout } from './dialogs'
import { insertSnippetMenu } from './snippets'
import { toggleBookmark, jumpBookmark, clearBookmarks } from './bookmarks'
import { goBack, goForward, canGoBack, canGoForward } from './nav'
import { newProjectDialog } from './startpage'
import { canPreview, togglePreview } from './preview'
import type { PickerMode } from './quick-picker'
import type { initDebugger } from './debugger'

// —— 工作台：顶部菜单栏（对标 VS / VS Code）、全局快捷键、状态栏上的可点击项 ——

export function initWorkbench(ctx: {
  openPicker: (mode: PickerMode) => void
  showPanel: (panel: PanelName) => Promise<void>
  openFolderDlg: () => Promise<void>
  openFileDlg: () => Promise<void>
  openRecent: (path: string) => Promise<void>
  debug: ReturnType<typeof initDebugger>
}): void {
  const report = (error: unknown): void => showFeedback(error instanceof Error ? error.message : String(error))
  const hasFile = (): boolean => Boolean(activeTab())
  const hasFolder = (): boolean => Boolean(state.folder)
  const app = $('app')
  const sideVisible = (): boolean => !app.classList.contains('no-side')
  const panelVisible = (): boolean => !$('console-wrap').classList.contains('collapsed')
  const run = (id: string) => () => editorAction(id)
  const trigger = (handler: string) => () => { editor.focus(); editor.trigger('menu', handler, null) }
  const togglePanel = (): void => { $('console-wrap').classList.toggle('collapsed') }
  const toggleSide = (): void => { app.classList.toggle('no-side') }
  let recent: { recentFolders: string[]; recentFiles: string[] } = { recentFolders: [], recentFiles: [] }
  const loadRecent = (): void => { void window.ide.recentFolders().then((r) => { recent = r }).catch(() => undefined) }
  loadRecent()
  bus.on('folder:opened', loadRecent)
  bus.on('tab:active', loadRecent)

  const tail = (p: string): string => {
    const parts = p.split(/[\\/]/).filter(Boolean)
    return parts.length > 2 ? '…\\' + parts.slice(-2).join('\\') : p
  }

  const menus: Array<[string, () => MenuItem[]]> = [
    ['文件', () => [
      { label: '新建项目…', icon: 'project', shortcut: 'Ctrl+Shift+N', run: newProjectDialog },
      { label: '新建文件…', icon: 'filePlus', shortcut: 'Ctrl+N', run: () => hasFolder() ? newEntry(false) : $('btn-newfile').click() },
      { label: '新建文件夹…', icon: 'folderPlus', enabled: hasFolder, run: () => newEntry(true) },
      '-',
      { label: '打开文件…', icon: 'fileCode', shortcut: 'Ctrl+O', run: ctx.openFileDlg },
      { label: '打开文件夹…', icon: 'folderOpen', run: ctx.openFolderDlg },
      ...recent.recentFolders.filter((f) => f !== state.folder).slice(0, 3).map((f) => ({
        label: '最近：' + tail(f), icon: 'folder', run: () => ctx.openRecent(f)
      })),
      ...recent.recentFiles.slice(0, 3).map((f) => ({
        label: '最近：' + (f.split(/[\\/]/).pop() ?? f), icon: 'file', run: () => ctx.openRecent(f)
      })),
      '-',
      { label: '保存', icon: 'save', shortcut: 'Ctrl+S', enabled: hasFile, run: () => $('btn-save').click() },
      { label: '全部保存', shortcut: 'Ctrl+Shift+S', enabled: hasUnsavedTabs, run: saveEverything },
      { label: '自动保存', checked: () => settings().autoSave !== 'off', run: () => bus.emit('pane:show', 'settings') },
      '-',
      { label: '关闭编辑器', shortcut: 'Ctrl+W', enabled: hasFile, run: () => { const t = activeTab(); if (t) closeTab(t) } },
      { label: '关闭全部编辑器', enabled: () => allTabs().length > 0, run: () => { closeTabs([...allTabs()]) } },
      '-',
      { label: '设置', icon: 'settings', shortcut: 'Ctrl+,', run: () => bus.emit('pane:show', 'settings') },
      '-',
      { label: '退出', run: () => window.close() }
    ]],
    ['编辑', () => [
      { label: '撤销', icon: 'undo', shortcut: 'Ctrl+Z', enabled: hasFile, run: trigger('undo') },
      { label: '重做', shortcut: 'Ctrl+Y', enabled: hasFile, run: trigger('redo') },
      '-',
      { label: '剪切', shortcut: 'Ctrl+X', enabled: hasFile, run: run('editor.action.clipboardCutAction') },
      { label: '复制', icon: 'copy', shortcut: 'Ctrl+C', enabled: hasFile, run: run('editor.action.clipboardCopyAction') },
      { label: '粘贴', shortcut: 'Ctrl+V', enabled: hasFile, run: run('editor.action.clipboardPasteAction') },
      '-',
      { label: '查找', icon: 'search', shortcut: 'Ctrl+F', enabled: hasFile, run: run('actions.find') },
      { label: '替换', shortcut: 'Ctrl+H', enabled: hasFile, run: run('editor.action.startFindReplaceAction') },
      { label: '在项目中搜索', shortcut: 'Ctrl+Shift+F', run: openSearchView },
      '-',
      { label: '切换行注释', shortcut: 'Ctrl+/', enabled: hasFile, run: run('editor.action.commentLine') },
      { label: '向上移动行', shortcut: 'Alt+↑', enabled: hasFile, run: run('editor.action.moveLinesUpAction') },
      { label: '向下移动行', shortcut: 'Alt+↓', enabled: hasFile, run: run('editor.action.moveLinesDownAction') },
      { label: '向下复制行', shortcut: 'Shift+Alt+↓', enabled: hasFile, run: run('editor.action.copyLinesDownAction') },
      { label: '格式化文档', shortcut: 'Ctrl+K Ctrl+D', enabled: () => ['json', 'javascript', 'typescript', 'css', 'html'].includes(activeTab()?.model.getLanguageId() ?? ''), run: run('editor.action.formatDocument') },
      { label: '升序排列选中行', icon: 'sortAsc', enabled: hasFile, run: run('editor.action.sortLinesAscending') },
      { label: '删除重复行', enabled: hasFile, run: () => {
        const model = editor.getModel()
        const sel = editor.getSelection()
        if (!model || !sel) return
        const start = sel.isEmpty() ? 1 : sel.startLineNumber
        const end = sel.isEmpty() ? model.getLineCount() : sel.endLineNumber
        const range = new monaco.Range(start, 1, end, model.getLineMaxColumn(end))
        const lines = model.getValueInRange(range).split(/\r?\n/)
        const unique = Array.from(new Set(lines))
        if (unique.length === lines.length) { showFeedback('没有发现重复行'); return }
        editor.executeEdits('dedupe-lines', [{ range, text: unique.join(model.getEOL()) }])
        showFeedback(`已移除 ${lines.length - unique.length} 行重复内容`)
      } },
      { label: '转为大写', enabled: hasFile, run: run('editor.action.transformToUppercase') },
      { label: '转为小写', enabled: hasFile, run: run('editor.action.transformToLowercase') },
      { label: '插入代码片段…', icon: 'snippet', shortcut: 'Ctrl+K Ctrl+X', enabled: hasFile, run: insertSnippetMenu },
      '-',
      { label: '切换书签', icon: 'bookmark', shortcut: 'Ctrl+K Ctrl+K', enabled: hasFile, run: toggleBookmark },
      { label: '下一个书签', shortcut: 'Ctrl+K Ctrl+N', run: () => jumpBookmark(1) },
      { label: '上一个书签', shortcut: 'Ctrl+K Ctrl+P', run: () => jumpBookmark(-1) },
      { label: '清除所有书签', shortcut: 'Ctrl+K Ctrl+L', run: clearBookmarks },
      '-',
      { label: '折叠 / 展开当前块', shortcut: 'Ctrl+M Ctrl+M', enabled: hasFile, run: run('editor.toggleFold') },
      { label: '全部折叠（只看函数名）', shortcut: 'Ctrl+M Ctrl+O', enabled: hasFile, run: run('editor.foldAll') },
      { label: '全部展开', shortcut: 'Ctrl+M Ctrl+L', enabled: hasFile, run: run('editor.unfoldAll') },
      '-',
      { label: '全选', shortcut: 'Ctrl+A', enabled: hasFile, run: run('editor.action.selectAll') }
    ]],
    ['视图', () => [
      { label: '命令面板…', icon: 'command', shortcut: 'Ctrl+Shift+P', run: () => ctx.openPicker('commands') },
      { label: '快速打开文件…', icon: 'search', shortcut: 'Ctrl+P', run: () => ctx.openPicker('files') },
      { label: '跳转到行…', shortcut: 'Ctrl+G', enabled: hasFile, run: run('editor.action.gotoLine') },
      { label: '跳转到符号…', shortcut: 'Ctrl+Shift+O', enabled: hasFile, run: run('editor.action.quickOutline') },
      { label: '向后导航', icon: 'arrowLeft', shortcut: 'Alt+←', enabled: canGoBack, run: goBack },
      { label: '向前导航', icon: 'arrowRight', shortcut: 'Alt+→', enabled: canGoForward, run: goForward },
      '-',
      { label: '资源管理器', icon: 'files', shortcut: 'Ctrl+Shift+E', run: () => bus.emit('pane:show', 'files') },
      { label: '搜索', icon: 'search', shortcut: 'Ctrl+Shift+F', run: openSearchView },
      { label: '文档大纲', icon: 'outline', shortcut: 'Ctrl+Alt+T', run: () => bus.emit('pane:show', 'outline') },
      { label: '源代码管理 (Git)', icon: 'gitBranch', shortcut: 'Ctrl+Shift+G', run: () => bus.emit('pane:show', 'git') },
      { label: '开发工具箱', icon: 'wrench', shortcut: 'Ctrl+Shift+D', run: () => bus.emit('pane:show', 'devtools') },
      { label: '实时预览 Markdown / HTML', icon: 'eye', shortcut: 'Ctrl+Shift+V', enabled: canPreview, run: togglePreview },
      { label: 'AI 助手', icon: 'chat', shortcut: 'Ctrl+Shift+A', run: () => bus.emit('ai:open', 'code') },
      { label: 'Work 工作台', icon: 'folders', shortcut: 'Ctrl+Shift+W', run: () => bus.emit('ai:open', 'work') },
      '-',
      { label: '问题（错误列表）', icon: 'problems', shortcut: 'Ctrl+Shift+M', run: () => ctx.showPanel('problems') },
      { label: '任务列表（TODO）', icon: 'check', run: () => ctx.showPanel('tasks') },
      { label: '书签', icon: 'bookmark', shortcut: 'Ctrl+K Ctrl+W', run: () => ctx.showPanel('bookmarks') },
      { label: '输出', icon: 'output', run: () => ctx.showPanel('out') },
      { label: '终端', icon: 'terminal', shortcut: 'Ctrl+`', run: () => ctx.showPanel('term') },
      '-',
      { label: '侧栏', shortcut: 'Ctrl+B', checked: sideVisible, run: toggleSide },
      { label: '底部面板', shortcut: 'Ctrl+J', checked: panelVisible, run: togglePanel },
      { label: '自动换行', shortcut: 'Alt+Z', checked: () => settings().wordWrap, run: () => toggleSetting('wordWrap') },
      { label: '代码缩略图', checked: () => settings().minimap, run: () => toggleSetting('minimap') },
      { label: '粘性滚动', checked: () => settings().stickyScroll, run: () => toggleSetting('stickyScroll') },
      '-',
      { label: '放大', icon: 'zoomIn', shortcut: 'Ctrl+=', run: () => zoom(1) },
      { label: '缩小', shortcut: 'Ctrl+-', run: () => zoom(-1) },
      { label: '重置缩放', shortcut: 'Ctrl+0', run: () => zoom(0) }
    ]],
    ['运行', () => [
      { label: '运行当前文件', icon: 'play', shortcut: 'F5 / Ctrl+F5', enabled: () => !($('btn-run') as HTMLButtonElement).disabled, run: () => $('btn-run').click() },
      { label: '验证运行…', icon: 'play', enabled: () => !!activeTab() && !($('btn-run') as HTMLButtonElement).disabled, run: () => bus.emit('run:verify') },
      { label: '停止运行', icon: 'stop', enabled: () => !($('btn-stop') as HTMLButtonElement).disabled, run: () => $('btn-stop').click() },
      '-',
      { label: '调试当前 C/C++ 文件', icon: 'bug', enabled: ctx.debug.available, run: ctx.debug.open },
      { label: '切换断点', shortcut: 'F9', enabled: ctx.debug.canMark, run: ctx.debug.toggleAtCursor },
      '-',
      { label: '检查运行环境', icon: 'cpu', run: () => $('st-compiler').click() }
    ]],
    ['终端', () => [
      { label: '打开终端', icon: 'terminal', shortcut: 'Ctrl+`', run: () => ctx.showPanel('term') },
      { label: '查看程序输出', icon: 'output', run: () => ctx.showPanel('out') },
      { label: '清空输出', icon: 'trash', run: () => $('console-clear').click() }
    ]],
    ['帮助', () => [
      { label: '键盘快捷键', icon: 'keyboard', run: showShortcuts },
      { label: '命令面板（搜索全部功能）', icon: 'command', shortcut: 'Ctrl+Shift+P', run: () => ctx.openPicker('commands') },
      '-',
      { label: '关于 Alcor', icon: 'info', run: showAbout }
    ]]
  ]
  initMenubar($('menubar'), menus, report)

  async function saveEverything(): Promise<void> {
    const count = await saveAll()
    showFeedback(count ? `已保存 ${count} 个文件` : '没有需要保存的文件')
  }

  // —— 全局快捷键（编辑器内部已有的 Ctrl+F / Ctrl+/ 等交给 Monaco）——
  window.addEventListener('keydown', (e) => {
    if (!$('work-surface').hidden) return
    if (e.defaultPrevented || e.isComposing || isChordKey(e) || document.querySelector('dialog[open]')) return
    const ctrl = e.ctrlKey || e.metaKey
    const key = e.key.toLowerCase()
    const handle = (fn: () => unknown): void => {
      e.preventDefault()
      e.stopPropagation()
      void Promise.resolve().then(fn).catch(report)
    }
    if (ctrl && e.key === 'Tab') return handle(() => cycleTab(e.shiftKey ? -1 : 1))
    // 向后 / 向前导航（VS Code 同款 Alt+← / Alt+→）
    if (e.altKey && !ctrl && !e.shiftKey && e.key === 'ArrowLeft') return handle(goBack)
    if (e.altKey && !ctrl && !e.shiftKey && e.key === 'ArrowRight') return handle(goForward)
    // VS「文档大纲」Ctrl+Alt+T
    if (ctrl && e.altKey && !e.shiftKey && key === 't') return handle(() => bus.emit('pane:show', 'outline'))
    if (!ctrl || e.altKey) return
    if (e.shiftKey) {
      if (key === 'n') return handle(newProjectDialog)
      if (key === 'e') return handle(() => bus.emit('pane:show', 'files'))
      if (key === 'm') return handle(() => ctx.showPanel('problems'))
      if (key === 's') return handle(saveEverything)
      return
    }
    if (key === 'w') return handle(() => { const t = activeTab(); if (t) closeTab(t) })
    if (key === 'n') return handle(() => hasFolder() ? newEntry(false) : $('btn-newfile').click())
    if (key === 'o') return handle(ctx.openFileDlg)
    if (key === ',') return handle(() => bus.emit('pane:show', 'settings'))
    if (key === '=' || key === '+') return handle(() => zoom(1))
    if (key === '-') return handle(() => zoom(-1))
    if (key === '0') return handle(() => zoom(0))
  }, { capture: true })

  // —— 编辑器里 Ctrl+滚轮缩放（与 VS Code 一致）——
  $('editor-host').addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return
    e.preventDefault()
    zoom(e.deltaY < 0 ? 1 : -1)
  }, { passive: false, capture: true })

  // 资源管理器里「还没打开文件夹」时的大按钮
  $('ex-open').addEventListener('click', () => void ctx.openFolderDlg().catch(report))

  // —— VS 键盘方案的组合键（Ctrl+K / Ctrl+M 开头的两段式），只在编辑器里生效；部分同时进右键菜单 ——
  const K = monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyK
  const M = monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyM
  const chord = (first: number, key: monaco.KeyCode): number => monaco.KeyMod.chord(first, monaco.KeyMod.CtrlCmd | key)
  const vsActions: Array<{ id: string; label: string; keys: number[]; menu?: string; order?: number; run: () => unknown }> = [
    { id: 'anvil.bookmark.toggle', label: '切换书签', keys: [chord(K, monaco.KeyCode.KeyK)], menu: '8_anvil', order: 1, run: toggleBookmark },
    { id: 'anvil.bookmark.next', label: '下一个书签', keys: [chord(K, monaco.KeyCode.KeyN)], run: () => jumpBookmark(1) },
    { id: 'anvil.bookmark.prev', label: '上一个书签', keys: [chord(K, monaco.KeyCode.KeyP)], run: () => jumpBookmark(-1) },
    { id: 'anvil.bookmark.clear', label: '清除所有书签', keys: [chord(K, monaco.KeyCode.KeyL)], run: clearBookmarks },
    { id: 'anvil.bookmark.window', label: '书签窗口', keys: [chord(K, monaco.KeyCode.KeyW)], run: () => ctx.showPanel('bookmarks') },
    { id: 'anvil.snippet.insert', label: '插入代码片段…', keys: [chord(K, monaco.KeyCode.KeyX)], menu: '8_anvil', order: 2, run: insertSnippetMenu },
    { id: 'anvil.format.vs', label: '格式化文档（VS）', keys: [chord(K, monaco.KeyCode.KeyD)], run: () => editorAction('editor.action.formatDocument') },
    { id: 'anvil.fold.toggle', label: '折叠 / 展开当前块', keys: [chord(M, monaco.KeyCode.KeyM)], run: () => editorAction('editor.toggleFold') },
    { id: 'anvil.fold.all', label: '全部折叠', keys: [chord(M, monaco.KeyCode.KeyO)], run: () => editorAction('editor.foldAll') },
    { id: 'anvil.fold.none', label: '全部展开', keys: [chord(M, monaco.KeyCode.KeyL)], run: () => editorAction('editor.unfoldAll') },
    { id: 'anvil.search.selection', label: '在项目中搜索选中内容', keys: [], menu: '8_anvil', order: 3, run: openSearchView }
  ]
  for (const a of vsActions) {
    editor.addAction({
      id: a.id, label: a.label, keybindings: a.keys,
      contextMenuGroupId: a.menu, contextMenuOrder: a.order,
      run: () => { void Promise.resolve().then(a.run).catch(report) }
    })
  }

  // —— 标签栏右端「所有打开的文件」下拉（对标 VS 的文档井下拉）——
  $('tab-list').addEventListener('click', () => {
    const tabs = allTabs()
    showMenu(tabs.length ? [
      ...tabs.map((t) => ({
        label: (isDirty(t) ? '● ' : '') + (t.path.split(/[\\/]/).pop() ?? t.path),
        shortcut: t.path.replace(/[\\/][^\\/]*$/, '').split(/[\\/]/).slice(-2).join('\\'),
        checked: () => activeTab() === t,
        run: () => openFile(t.path)
      })),
      '-' as const,
      { label: '全部关闭', icon: 'x', run: () => { closeTabs([...tabs]) } }
    ] : [{ label: '没有打开的文件', enabled: () => false, run: () => undefined }], $('tab-list'), { onError: report })
  })

  // —— 工具栏 ← → 导航按钮 ——
  const backBtn = $('btn-back') as HTMLButtonElement
  const fwdBtn = $('btn-forward') as HTMLButtonElement
  backBtn.addEventListener('click', () => void goBack())
  fwdBtn.addEventListener('click', () => void goForward())
  bus.on('nav:changed', () => {
    backBtn.disabled = !canGoBack()
    fwdBtn.disabled = !canGoForward()
  })

  // —— 状态栏：缩进、换行符、语言（点击可改，与 VS Code 一致）——
  const indent = $('st-indent') as HTMLButtonElement
  const eol = $('st-eol') as HTMLButtonElement
  const cursor = $('st-cursor') as HTMLButtonElement
  function renderStatus(): void {
    // 没打开文件时 Monaco 仍有一个空的默认模型，状态栏这几项不该显示
    const model = activeTab() ? editor.getModel() : null
    for (const item of [indent, eol, cursor, $('st-encoding'), $('st-lang')]) item.hidden = !model
    if (!model) return
    const o = model.getOptions()
    indent.textContent = o.insertSpaces ? `空格：${o.tabSize}` : `Tab 宽度：${o.tabSize}`
    eol.textContent = model.getEOL() === '\r\n' ? 'CRLF' : 'LF'
    $('st-lang').textContent = $('lang-badge').textContent ?? ''
  }
  editor.onDidChangeModel(renderStatus)
  editor.onDidChangeModelOptions(renderStatus)
  editor.onDidChangeModelContent(() => { if (eol.textContent !== (editor.getModel()?.getEOL() === '\r\n' ? 'CRLF' : 'LF')) renderStatus() })
  bus.on('settings:changed', renderStatus)
  bus.on('tab:active', renderStatus)
  bus.on('tabs:changed', renderStatus)
  renderStatus()

  cursor.addEventListener('click', () => void editorAction('editor.action.gotoLine'))
  indent.addEventListener('click', () => {
    const model = editor.getModel()
    if (!model) return
    const set = (insertSpaces: boolean, tabSize: number) => () => {
      model.updateOptions({ insertSpaces, tabSize, indentSize: tabSize })
      renderStatus()
    }
    showMenu([
      { label: '用空格缩进：2', checked: () => model.getOptions().insertSpaces && model.getOptions().tabSize === 2, run: set(true, 2) },
      { label: '用空格缩进：4', checked: () => model.getOptions().insertSpaces && model.getOptions().tabSize === 4, run: set(true, 4) },
      { label: '用 Tab 缩进', checked: () => !model.getOptions().insertSpaces, run: set(false, model.getOptions().tabSize) },
      '-',
      { label: '把缩进统一转成空格', run: run('editor.action.indentationToSpaces') },
      { label: '把缩进统一转成 Tab', run: run('editor.action.indentationToTabs') }
    ], indent, { onError: report, className: 'up' })
  })
  eol.addEventListener('click', () => {
    const model = editor.getModel()
    if (!model) return
    showMenu([
      { label: 'CRLF（Windows 默认）', checked: () => model.getEOL() === '\r\n', run: () => { model.pushEOL(monaco.editor.EndOfLineSequence.CRLF); renderStatus() } },
      { label: 'LF（Linux / macOS）', checked: () => model.getEOL() === '\n', run: () => { model.pushEOL(monaco.editor.EndOfLineSequence.LF); renderStatus() } }
    ], eol, { onError: report, className: 'up' })
  })
}
