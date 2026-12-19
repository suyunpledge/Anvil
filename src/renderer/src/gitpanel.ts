import { $, el, bus, state, showFeedback } from './core'
import { openFile } from './editor'
import { icon, fileBadge } from './icons'
import type { GitFileStatus, GitStatusSnapshot } from '../../shared/types'

// —— Git 源代码管理侧栏面板 + 状态栏分支指示 + 活动栏变更徽章 ——

let snapshot: GitStatusSnapshot | null = null
let activeDiff: { file: string; staged: boolean; text: string } | null = null
let commitDraft = ''
let loading = false
let statusRequest = 0

function fullPath(rel: string): string {
  if (!state.folder) return rel
  const sep = state.folder.includes('\\') ? '\\' : '/'
  return state.folder.replace(/[\\/]+$/, '') + sep + rel.replace(/[\\/]/g, sep)
}

function statusLetter(item: GitFileStatus, forStaged: boolean): string {
  if (item.untracked) return 'U'
  const c = forStaged ? item.indexStatus : item.workStatus
  return c || 'M'
}

function updateIndicators(): void {
  const badge = document.getElementById('git-badge')
  const stBtn = document.getElementById('st-git')
  const stLabel = document.getElementById('st-git-label')
  if (!snapshot || !snapshot.isRepo || snapshot.error || !state.folder) {
    if (badge) badge.textContent = ''
    if (stBtn) stBtn.hidden = true
    return
  }
  const count = snapshot.changes.length
  if (badge) badge.textContent = count > 99 ? '99+' : count > 0 ? String(count) : ''
  if (stBtn && stLabel) {
    stBtn.hidden = false
    stLabel.textContent = count > 0 ? `${snapshot.branch} · ${count}` : snapshot.branch
  }
}

function renderDiffBox(diffText: string): HTMLElement {
  const box = el('div', 'git-diff-box')
  const lines = diffText.split(/\r?\n/)
  if (!diffText.trim()) {
    box.textContent = '（无文本差异或为未跟踪的新文件）'
    return box
  }
  for (const line of lines.slice(0, 260)) {
    const span = el('span', '', line + '\n')
    if (line.startsWith('+') && !line.startsWith('+++')) span.className = 'gd-add'
    else if (line.startsWith('-') && !line.startsWith('---')) span.className = 'gd-del'
    else if (line.startsWith('@@')) span.className = 'gd-hunk'
    box.append(span)
  }
  if (lines.length > 260) {
    box.append(el('span', 'gd-hunk', `… 其余 ${lines.length - 260} 行已省略`))
  }
  return box
}

function render(): void {
  const body = document.getElementById('git-body')
  if (!body) return
  body.replaceChildren()
  const stageAllBtn = document.getElementById('git-stage-all') as HTMLButtonElement | null

  if (!state.folder) {
    if (stageAllBtn) stageAllBtn.disabled = true
    const empty = el('div', 'git-empty')
    empty.append(el('p', '', '请先打开一个代码文件夹，然后即可在这里查看 Git 分支、暂存更改、查看 Diff 和提交记录。'))
    body.append(empty)
    return
  }

  if (!snapshot) {
    if (stageAllBtn) stageAllBtn.disabled = true
    body.append(el('div', 'git-empty', loading ? '正在读取 Git 状态…' : '点击右上角刷新按钮检测 Git 仓库。'))
    return
  }

  if (!snapshot.available) {
    if (stageAllBtn) stageAllBtn.disabled = true
    const empty = el('div', 'git-empty')
    empty.append(el('p', '', '当前系统未检测到 Git 命令行工具。安装 Git 后重启 Alcor 即可使用源代码管理功能。'))
    body.append(empty)
    return
  }

  if (snapshot.error) {
    if (stageAllBtn) stageAllBtn.disabled = true
    const error = el('div', 'git-empty')
    error.append(el('p', '', snapshot.error))
    const retry = el('button', 'big-btn', '重新检测 Git') as HTMLButtonElement
    retry.type = 'button'
    retry.onclick = () => void refreshGit()
    error.append(retry)
    body.append(error)
    return
  }

  if (!snapshot.isRepo) {
    if (stageAllBtn) stageAllBtn.disabled = true
    const empty = el('div', 'git-empty')
    empty.append(el('p', '', '当前文件夹还不是 Git 仓库。可以一键初始化仓库开始版本控制。'))
    const initBtn = el('button', 'big-btn primary') as HTMLButtonElement
    initBtn.type = 'button'
    initBtn.innerHTML = `${icon('gitBranch')}<span>初始化 Git 仓库</span>`
    initBtn.addEventListener('click', () => {
      void window.ide.gitInit(state.folder!).then(() => {
        showFeedback('已初始化 Git 仓库')
        return refreshGit()
      }).catch((e) => showFeedback('初始化失败：' + String(e)))
    })
    empty.append(initBtn)
    body.append(empty)
    return
  }

  if (stageAllBtn) stageAllBtn.disabled = snapshot.changes.length === 0

  // 分支卡片
  const branchCard = el('div', 'git-branch-card')
  branchCard.innerHTML = `${icon('gitBranch')}<span class="git-branch-name"></span>`
  branchCard.querySelector('.git-branch-name')!.textContent = snapshot.branch
  body.append(branchCard)

  // 提交输入区
  const staged = snapshot.changes.filter((c) => c.staged)
  const unstaged = snapshot.changes.filter((c) => c.untracked || (c.workStatus && c.workStatus !== ' '))

  const commitBox = el('div', 'git-commit-box')
  const msg = document.createElement('textarea')
  msg.placeholder = '输入提交说明（Ctrl+Enter 提交）…'
  msg.value = commitDraft
  msg.addEventListener('input', () => { commitDraft = msg.value })
  const commitBtn = el('button', 'git-commit-btn') as HTMLButtonElement
  commitBtn.type = 'button'
  commitBtn.innerHTML = `${icon('check')}<span>提交${staged.length ? ` (${staged.length} 已暂存)` : ''}</span>`
  commitBtn.disabled = snapshot.changes.length === 0
  const doCommit = async (): Promise<void> => {
    const text = msg.value.trim()
    if (!text) {
      showFeedback('请先输入提交说明')
      msg.focus()
      return
    }
    commitBtn.disabled = true
    try {
      // 如果没有手动暂存的文件，自动暂存全部更改再提交，体验更顺手
      if (staged.length === 0 && unstaged.length > 0) {
        await window.ide.gitStage(state.folder!)
      }
      await window.ide.gitCommit(state.folder!, text)
      commitDraft = ''
      activeDiff = null
      showFeedback('已提交更改：' + text)
      await refreshGit()
    } catch (e) {
      showFeedback('提交失败：' + String(e))
      commitBtn.disabled = false
    }
  }
  commitBtn.addEventListener('click', () => void doCommit())
  msg.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault()
      void doCommit()
    }
  })
  commitBox.append(msg, commitBtn)
  body.append(commitBox)

  // 渲染文件变更列表
  const addSection = (title: string, items: GitFileStatus[], isStaged: boolean): void => {
    if (!items.length) return
    const head = el('div', 'git-sec-head')
    head.append(el('span', '', `${title} (${items.length})`))
    const bulkBtn = el('button', 'mini-btn icon-only') as HTMLButtonElement
    bulkBtn.type = 'button'
    bulkBtn.title = isStaged ? '全部取消暂存' : '全部暂存'
    bulkBtn.innerHTML = icon(isStaged ? 'minus' : 'plus')
    bulkBtn.addEventListener('click', () => {
      const op = isStaged ? window.ide.gitUnstage(state.folder!) : window.ide.gitStage(state.folder!)
      void op.then(refreshGit).catch((e) => showFeedback(String(e)))
    })
    head.append(bulkBtn)
    body.append(head)

    const list = el('div', 'git-list')
    for (const item of items) {
      const name = item.path.split('/').pop() ?? item.path
      const dir = item.path.slice(0, -name.length).replace(/\/$/, '')
      const code = statusLetter(item, isStaged)
      const row = el('div', 'git-row')
      row.title = item.path
      row.insertAdjacentHTML('beforeend', fileBadge(name))
      row.append(el('span', 'git-row-name', name))
      if (dir) row.append(el('span', 'git-row-dir', dir))

      const actions = el('span', 'git-row-actions')
      const diffBtn = el('button', 'mini-btn icon-only') as HTMLButtonElement
      diffBtn.type = 'button'
      diffBtn.title = '查看差异 (Diff)'
      diffBtn.innerHTML = icon('gitDiff')
      diffBtn.addEventListener('click', (ev) => {
        ev.stopPropagation()
        void showFileDiff(item.path, isStaged)
      })
      actions.append(diffBtn)

      if (!isStaged && !item.untracked) {
        const discardBtn = el('button', 'mini-btn icon-only') as HTMLButtonElement
        discardBtn.type = 'button'
        discardBtn.title = '放弃修改'
        discardBtn.innerHTML = icon('undo')
        discardBtn.addEventListener('click', (ev) => {
          ev.stopPropagation()
          if (!confirm(`确定放弃对「${item.path}」的未暂存修改吗？此操作不可撤销。`)) return
          void window.ide.gitDiscard(state.folder!, item.path).then(() => {
            showFeedback('已还原 ' + name)
            return refreshGit()
          }).catch((e) => showFeedback('还原失败：' + String(e)))
        })
        actions.append(discardBtn)
      }

      const toggleBtn = el('button', 'mini-btn icon-only') as HTMLButtonElement
      toggleBtn.type = 'button'
      toggleBtn.title = isStaged ? '取消暂存' : '暂存更改'
      toggleBtn.innerHTML = icon(isStaged ? 'minus' : 'plus')
      toggleBtn.addEventListener('click', (ev) => {
        ev.stopPropagation()
        const op = isStaged
          ? window.ide.gitUnstage(state.folder!, item.path)
          : window.ide.gitStage(state.folder!, item.path)
        void op.then(refreshGit).catch((e) => showFeedback(String(e)))
      })
      actions.append(toggleBtn)

      row.append(actions, el('span', `git-code ${code}`, code))
      row.addEventListener('click', () => {
        if (code !== 'D') void openFile(fullPath(item.path)).catch(() => undefined)
        void showFileDiff(item.path, isStaged)
      })
      list.append(row)
    }
    body.append(list)
  }

  addSection('已暂存更改', staged, true)
  addSection('工作区更改', unstaged, false)

  if (snapshot.changes.length === 0) {
    body.append(el('div', 'git-empty', '工作区干净，没有未提交的更改。'))
  }

  // Diff 预览区
  if (activeDiff) {
    const dHead = el('div', 'git-sec-head')
    dHead.append(el('span', '', `差异预览 · ${activeDiff.file.split('/').pop()}`))
    const closeDiff = el('button', 'mini-btn icon-only') as HTMLButtonElement
    closeDiff.type = 'button'
    closeDiff.title = '关闭差异预览'
    closeDiff.innerHTML = icon('x')
    closeDiff.addEventListener('click', () => { activeDiff = null; render() })
    dHead.append(closeDiff)
    body.append(dHead, renderDiffBox(activeDiff.text))
  }

  // 最近提交历史
  if (snapshot.commits.length) {
    const hHead = el('div', 'git-sec-head')
    hHead.append(el('span', '', `最近提交 (${snapshot.commits.length})`))
    body.append(hHead)
    const list = el('div', 'git-list')
    for (const c of snapshot.commits) {
      const card = el('div', 'git-log-item')
      const top = el('div', 'git-log-top')
      top.append(el('span', 'git-log-hash', c.hash), el('span', '', `${c.author} · ${c.date}`))
      const text = el('div', 'git-log-msg', c.message)
      text.title = `${c.hash} ${c.message}`
      card.append(top, text)
      list.append(card)
    }
    body.append(list)
  }
}

async function showFileDiff(file: string, staged: boolean): Promise<void> {
  if (!state.folder) return
  try {
    const text = await window.ide.gitDiff(state.folder, file, staged)
    activeDiff = { file, staged, text }
    render()
  } catch (e) {
    showFeedback('获取差异失败：' + String(e))
  }
}

export async function refreshGit(): Promise<void> {
  const request = ++statusRequest
  const folder = state.folder
  if (!folder) {
    loading = false
    snapshot = null
    activeDiff = null
    updateIndicators()
    render()
    return
  }
  loading = true
  if (!snapshot || snapshot.error) {
    snapshot = null
    render()
  }
  try {
    const result = await window.ide.gitStatus(folder)
    if (request === statusRequest && folder === state.folder) snapshot = result
  } catch {
    if (request === statusRequest && folder === state.folder) snapshot = null
  } finally {
    if (request === statusRequest) {
      loading = false
      updateIndicators()
      render()
    }
  }
}

export function initGitPanel(): void {
  $('git-refresh').addEventListener('click', () => void refreshGit())
  $('git-stage-all').addEventListener('click', () => {
    if (!state.folder) return
    void window.ide.gitStage(state.folder).then(() => {
      showFeedback('已暂存全部更改')
      return refreshGit()
    }).catch((e) => showFeedback(String(e)))
  })
  $('st-git').addEventListener('click', () => bus.emit('pane:show', 'git'))

  bus.on('folder:opened', () => {
    activeDiff = null
    snapshot = null
    commitDraft = ''
    updateIndicators()
    void refreshGit()
  })
  bus.on('file:saved', () => void refreshGit())
  bus.on('pane:shown', (name) => { if (name === 'git') void refreshGit() })
  render()
}
