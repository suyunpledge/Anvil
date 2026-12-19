import { $, bus } from './core'
import { activeTab, editor } from './editor'

// —— Markdown / HTML 分屏实时预览 ——

let previewOpen = false
let updateTimer: ReturnType<typeof setTimeout> | undefined

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function inlineMd(text: string): string {
  let out = esc(text)
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>')
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>')
  out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>')
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
  return out
}

function renderMarkdown(src: string): string {
  const lines = src.replace(/\r\n/g, '\n').split('\n')
  const html: string[] = []
  let inCode = false
  let codeLines: string[] = []
  let inUl = false
  let inOl = false

  const closeLists = () => {
    if (inUl) { html.push('</ul>'); inUl = false }
    if (inOl) { html.push('</ol>'); inOl = false }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.trimStart().startsWith('```')) {
      closeLists()
      if (!inCode) {
        inCode = true
        codeLines = []
      } else {
        inCode = false
        html.push(`<pre><code>${esc(codeLines.join('\n'))}</code></pre>`)
      }
      continue
    }
    if (inCode) {
      codeLines.push(line)
      continue
    }
    if (!line.trim()) {
      closeLists()
      continue
    }
    if (/^---+$|^\*\*\*+$/.test(line.trim())) {
      closeLists()
      html.push('<hr>')
      continue
    }
    const h = /^(#{1,4})\s+(.+)$/.exec(line)
    if (h) {
      closeLists()
      const lvl = h[1].length
      html.push(`<h${lvl}>${inlineMd(h[2])}</h${lvl}>`)
      continue
    }
    if (line.startsWith('> ')) {
      closeLists()
      html.push(`<blockquote>${inlineMd(line.slice(2))}</blockquote>`)
      continue
    }
    const ul = /^\s*[-*+]\s+(.+)$/.exec(line)
    if (ul) {
      if (inOl) { html.push('</ol>'); inOl = false }
      if (!inUl) { html.push('<ul>'); inUl = true }
      html.push(`<li>${inlineMd(ul[1])}</li>`)
      continue
    }
    const ol = /^\s*\d+\.\s+(.+)$/.exec(line)
    if (ol) {
      if (inUl) { html.push('</ul>'); inUl = false }
      if (!inOl) { html.push('<ol>'); inOl = true }
      html.push(`<li>${inlineMd(ol[1])}</li>`)
      continue
    }
    // 简易表格
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      closeLists()
      const parseRow = (r: string) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim())
      const headers = parseRow(line)
      i++
      const rows: string[][] = []
      while (i + 1 < lines.length && lines[i + 1].includes('|') && lines[i + 1].trim()) {
        i++
        rows.push(parseRow(lines[i]))
      }
      html.push(
        '<table><thead><tr>' +
          headers.map((c) => `<th>${inlineMd(c)}</th>`).join('') +
          '</tr></thead><tbody>' +
          rows.map((r) => '<tr>' + r.map((c) => `<td>${inlineMd(c)}</td>`).join('') + '</tr>').join('') +
          '</tbody></table>'
      )
      continue
    }
    closeLists()
    html.push(`<p>${inlineMd(line)}</p>`)
  }
  closeLists()
  if (inCode) html.push(`<pre><code>${esc(codeLines.join('\n'))}</code></pre>`)
  return html.join('\n')
}

function previewKind(): 'markdown' | 'html' | null {
  const tab = activeTab()
  if (!tab) return null
  const lang = tab.model.getLanguageId()
  if (lang === 'markdown') return 'markdown'
  if (lang === 'html') return 'html'
  return null
}

function syncToolbar(): void {
  const kind = previewKind()
  const btn = $('btn-preview')
  btn.hidden = !kind
  btn.classList.toggle('active', previewOpen && Boolean(kind))
  if (!kind && previewOpen) setPreview(false)
}

function renderPreview(): void {
  if (!previewOpen) return
  const kind = previewKind()
  const tab = activeTab()
  if (!kind || !tab) {
    setPreview(false)
    return
  }
  const mdBox = $('preview-md')
  const htmlFrame = $('preview-html') as HTMLIFrameElement
  const label = $('preview-label')
  const text = tab.model.getValue()
  if (kind === 'markdown') {
    label.textContent = 'Markdown 实时预览'
    mdBox.hidden = false
    htmlFrame.hidden = true
    mdBox.innerHTML = renderMarkdown(text)
  } else {
    label.textContent = 'HTML 实时预览'
    mdBox.hidden = true
    htmlFrame.hidden = false
    htmlFrame.srcdoc = text
  }
}

export function setPreview(open: boolean): void {
  const kind = previewKind()
  previewOpen = open && Boolean(kind)
  $('preview-pane').hidden = !previewOpen
  $('editor-host').classList.toggle('with-preview', previewOpen)
  $('btn-preview').classList.toggle('active', previewOpen)
  if (previewOpen) renderPreview()
  requestAnimationFrame(() => editor.layout())
}

export function togglePreview(): void {
  setPreview(!previewOpen)
}

export function canPreview(): boolean {
  return Boolean(previewKind())
}

export function initPreview(): void {
  $('btn-preview').addEventListener('click', () => togglePreview())
  $('preview-close').addEventListener('click', () => setPreview(false))
  $('preview-refresh').addEventListener('click', () => renderPreview())

  bus.on('tab:active', () => {
    syncToolbar()
    if (previewOpen) renderPreview()
  })
  bus.on('tabs:changed', () => syncToolbar())
  editor.onDidChangeModelContent(() => {
    if (!previewOpen) return
    clearTimeout(updateTimer)
    updateTimer = setTimeout(renderPreview, 180)
  })
  syncToolbar()
}
