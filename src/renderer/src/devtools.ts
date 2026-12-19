import { $, el, showFeedback } from './core'
import { editor, activeTab, copyText } from './editor'
import { icon } from './icons'

// —— 内置开发工具箱：JSON 格式化 / 编解码 / 时间戳 / 进制与颜色 / 正则测试 ——

type ToolTab = 'json' | 'encode' | 'time' | 'radix' | 'regex'

const TABS: Array<{ id: ToolTab; label: string; icon: string }> = [
  { id: 'json', label: 'JSON', icon: 'braces' },
  { id: 'encode', label: '编解码', icon: 'snippet' },
  { id: 'time', label: '时间戳', icon: 'clock' },
  { id: 'radix', label: '进制色', icon: 'hash' },
  { id: 'regex', label: '正则', icon: 'search' }
]

let activeTool: ToolTab = 'json'

function btn(text: string, onClick: () => void, cls = 'mini-btn'): HTMLButtonElement {
  const b = el('button', cls, text) as HTMLButtonElement
  b.type = 'button'
  b.addEventListener('click', onClick)
  return b
}

function renderJson(host: HTMLElement): void {
  const card = el('div', 'dt-card')
  const area = document.createElement('textarea')
  area.placeholder = '粘贴 JSON 文本，或点「读取当前文件」…'
  area.rows = 8
  const msg = el('div', 'dt-msg')
  const setMsg = (t: string, tone: '' | 'ok' | 'err' = '') => { msg.textContent = t; msg.className = 'dt-msg ' + tone }

  const format = (spaces: number) => {
    try {
      const parsed = JSON.parse(area.value)
      area.value = JSON.stringify(parsed, null, spaces)
      setMsg(spaces ? 'JSON 格式有效，已美化' : 'JSON 格式有效，已压缩', 'ok')
    } catch (e) {
      setMsg('语法错误：' + (e instanceof Error ? e.message : String(e)), 'err')
    }
  }

  const row1 = el('div', 'dt-row')
  row1.append(
    btn('美化 (2空格)', () => format(2), 'mini-btn accent'),
    btn('压缩', () => format(0)),
    btn('复制', () => { if (area.value) void copyText(area.value) })
  )
  const row2 = el('div', 'dt-row')
  row2.append(
    btn('读取当前文件', () => {
      const m = activeTab()?.model
      if (!m) { setMsg('当前没有打开的文件', 'err'); return }
      area.value = m.getValue()
      setMsg('已载入当前编辑器内容', 'ok')
    }),
    btn('写回编辑器', () => {
      const m = activeTab()?.model
      if (!m || !area.value) { setMsg('没有可写回的内容', 'err'); return }
      editor.executeEdits('devtools-json', [{ range: m.getFullModelRange(), text: area.value }])
      showFeedback('已将 JSON 写回当前编辑器')
    })
  )
  card.append(el('label', '', 'JSON 格式化与校验'), area, row1, row2, msg)
  host.append(card)
}

function renderEncode(host: HTMLElement): void {
  const card = el('div', 'dt-card')
  const input = document.createElement('textarea')
  input.placeholder = '输入原文或待解码内容…'
  input.rows = 4
  const output = document.createElement('textarea')
  output.placeholder = '转换结果…'
  output.rows = 4
  output.readOnly = true
  const msg = el('div', 'dt-msg')
  const run = (fn: (s: string) => string, okLabel: string) => {
    try {
      output.value = fn(input.value)
      msg.textContent = okLabel
      msg.className = 'dt-msg ok'
    } catch (e) {
      msg.textContent = '转换失败：' + (e instanceof Error ? e.message : String(e))
      msg.className = 'dt-msg err'
    }
  }
  const toBase64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)))
  const fromBase64 = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.trim()), (c) => c.charCodeAt(0)))
  const toUnicode = (s: string) => Array.from(s).map((ch) => {
    const code = ch.codePointAt(0) ?? 0
    return code > 127 ? '\\u' + code.toString(16).padStart(4, '0') : ch
  }).join('')
  const fromUnicode = (s: string) => s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))

  const row1 = el('div', 'dt-row')
  row1.append(
    btn('Base64 编码', () => run(toBase64, '已完成 Base64 编码'), 'mini-btn accent'),
    btn('Base64 解码', () => run(fromBase64, '已完成 Base64 解码'))
  )
  const row2 = el('div', 'dt-row')
  row2.append(
    btn('URL 编码', () => run(encodeURIComponent, '已完成 URL 编码')),
    btn('URL 解码', () => run(decodeURIComponent, '已完成 URL 解码')),
    btn('Unicode 编码', () => run(toUnicode, '已转为 \\u 转义')),
    btn('Unicode 解码', () => run(fromUnicode, '已解码 \\u 转义'))
  )
  const row3 = el('div', 'dt-row')
  row3.append(
    btn('复制结果', () => { if (output.value) void copyText(output.value) }),
    btn('上下交换', () => { const t = input.value; input.value = output.value; output.value = t })
  )
  card.append(el('label', '', '输入'), input, row1, row2, el('label', '', '结果'), output, row3, msg)
  host.append(card)
}

function renderTime(host: HTMLElement): void {
  const card = el('div', 'dt-card')
  const nowSec = () => Math.floor(Date.now() / 1000)
  const fmtDate = (d: Date) => {
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  }

  const tsInput = document.createElement('input')
  tsInput.type = 'text'
  tsInput.value = String(nowSec())
  const dateInput = document.createElement('input')
  dateInput.type = 'text'
  dateInput.value = fmtDate(new Date())
  const msg = el('div', 'dt-msg')

  const refreshNow = () => {
    const d = new Date()
    tsInput.value = String(Math.floor(d.getTime() / 1000))
    dateInput.value = fmtDate(d)
    msg.textContent = `毫秒时间戳：${d.getTime()}`
    msg.className = 'dt-msg ok'
  }

  const tsToDate = () => {
    const raw = tsInput.value.trim()
    const num = Number(raw)
    if (!Number.isFinite(num)) { msg.textContent = '请输入有效数字时间戳'; msg.className = 'dt-msg err'; return }
    const ms = raw.length >= 13 ? num : num * 1000
    const d = new Date(ms)
    dateInput.value = fmtDate(d)
    msg.textContent = `ISO: ${d.toISOString()}`
    msg.className = 'dt-msg ok'
  }

  const dateToTs = () => {
    const d = new Date(dateInput.value.trim().replace(' ', 'T'))
    if (Number.isNaN(d.getTime())) { msg.textContent = '无法解析日期格式（示例：2026-12-19 12:30:00）'; msg.className = 'dt-msg err'; return }
    tsInput.value = String(Math.floor(d.getTime() / 1000))
    msg.textContent = `毫秒：${d.getTime()}`
    msg.className = 'dt-msg ok'
  }

  const row = el('div', 'dt-row')
  row.append(
    btn('获取当前时间', refreshNow, 'mini-btn accent'),
    btn('时间戳 → 日期', tsToDate),
    btn('日期 → 时间戳', dateToTs),
    btn('复制秒级', () => void copyText(tsInput.value))
  )
  card.append(
    el('label', '', 'Unix 时间戳（秒 / 毫秒）'), tsInput,
    el('label', '', '本地日期时间'), dateInput,
    row, msg
  )
  host.append(card)
}

function renderRadixAndColor(host: HTMLElement): void {
  // 进制转换
  const card = el('div', 'dt-card')
  const makeInput = (ph: string) => {
    const inp = document.createElement('input')
    inp.type = 'text'
    inp.placeholder = ph
    return inp
  }
  const dec = makeInput('十进制，如 255')
  const hex = makeInput('十六进制，如 FF')
  const bin = makeInput('二进制，如 11111111')
  const oct = makeInput('八进制，如 377')
  const rMsg = el('div', 'dt-msg')

  const syncFrom = (val: string, base: number, source: HTMLInputElement) => {
    const clean = val.trim().replace(/^0[xXbBoO]/, '').replace(/\s+/g, '')
    if (!clean) {
      for (const i of [dec, hex, bin, oct]) if (i !== source) i.value = ''
      rMsg.textContent = ''
      return
    }
    const n = parseInt(clean, base)
    if (!Number.isFinite(n) || Number.isNaN(n)) {
      rMsg.textContent = '输入的数字不符合对应进制'
      rMsg.className = 'dt-msg err'
      return
    }
    if (dec !== source) dec.value = n.toString(10)
    if (hex !== source) hex.value = n.toString(16).toUpperCase()
    if (bin !== source) bin.value = n.toString(2)
    if (oct !== source) oct.value = n.toString(8)
    rMsg.textContent = `0x${n.toString(16).toUpperCase()} · 0b${n.toString(2)}`
    rMsg.className = 'dt-msg ok'
  }
  dec.addEventListener('input', () => syncFrom(dec.value, 10, dec))
  hex.addEventListener('input', () => syncFrom(hex.value, 16, hex))
  bin.addEventListener('input', () => syncFrom(bin.value, 2, bin))
  oct.addEventListener('input', () => syncFrom(oct.value, 8, oct))

  const grid = el('div', 'dt-grid-2')
  const wrap = (lbl: string, inp: HTMLInputElement) => {
    const box = el('div')
    box.append(el('label', '', lbl), inp)
    return box
  }
  grid.append(wrap('十进制 (DEC)', dec), wrap('十六进制 (HEX)', hex), wrap('二进制 (BIN)', bin), wrap('八进制 (OCT)', oct))
  card.append(el('label', '', '进制实时互转（位运算调试）'), grid, rMsg)
  host.append(card)

  // 颜色预览与 HEX <-> RGB
  const colorCard = el('div', 'dt-card')
  const hexIn = makeInput('#6E8FFF')
  hexIn.value = '#6E8FFF'
  const rgbIn = makeInput('rgb(110, 143, 255)')
  rgbIn.value = 'rgb(110, 143, 255)'
  const bar = el('div', 'dt-color-bar', '#6E8FFF')
  bar.style.background = '#6E8FFF'
  bar.style.color = '#0b1020'

  const applyHex = () => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hexIn.value.trim())
    if (!m) return
    const v = m[1]
    const r = parseInt(v.slice(0, 2), 16)
    const g = parseInt(v.slice(2, 4), 16)
    const b = parseInt(v.slice(4, 6), 16)
    const h = '#' + v.toUpperCase()
    rgbIn.value = `rgb(${r}, ${g}, ${b})`
    bar.style.background = h
    bar.style.color = (r * 0.299 + g * 0.587 + b * 0.114) > 150 ? '#10141f' : '#ffffff'
    bar.textContent = h
  }
  const applyRgb = () => {
    const m = /(\d{1,3})\D+(\d{1,3})\D+(\d{1,3})/.exec(rgbIn.value)
    if (!m) return
    const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])].map((n) => Math.max(0, Math.min(255, n)))
    const h = '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('').toUpperCase()
    hexIn.value = h
    bar.style.background = h
    bar.style.color = (r * 0.299 + g * 0.587 + b * 0.114) > 150 ? '#10141f' : '#ffffff'
    bar.textContent = h
  }
  hexIn.addEventListener('input', applyHex)
  rgbIn.addEventListener('input', applyRgb)
  const cRow = el('div', 'dt-row')
  cRow.append(btn('复制 HEX', () => void copyText(hexIn.value)), btn('复制 RGB', () => void copyText(rgbIn.value)))
  colorCard.append(el('label', '', '颜色预览与 HEX / RGB 转换'), bar, hexIn, rgbIn, cRow)
  host.append(colorCard)
}

function renderRegex(host: HTMLElement): void {
  const card = el('div', 'dt-card')
  const pat = document.createElement('input')
  pat.type = 'text'
  pat.placeholder = '正则表达式，如 \\b\\w+\\b'
  pat.value = '\\b[a-zA-Z_]\\w*\\b'
  const flags = document.createElement('input')
  flags.type = 'text'
  flags.placeholder = '标志位，如 gi'
  flags.value = 'g'
  const sample = document.createElement('textarea')
  sample.rows = 4
  sample.placeholder = '输入测试文本…'
  sample.value = 'int main(void) { return 0; }'
  const preview = el('div', 'dt-regex-preview')
  const msg = el('div', 'dt-msg')

  const test = () => {
    preview.replaceChildren()
    if (!pat.value) {
      preview.textContent = sample.value
      msg.textContent = ''
      return
    }
    try {
      const f = flags.value.includes('g') ? flags.value : flags.value + 'g'
      const re = new RegExp(pat.value, f)
      const text = sample.value
      let last = 0
      let count = 0
      let m: RegExpExecArray | null
      while ((m = re.exec(text)) !== null) {
        if (m.index > last) preview.append(text.slice(last, m.index))
        preview.append(el('mark', '', m[0] || '∅'))
        last = m.index + m[0].length
        count++
        if (m[0].length === 0) re.lastIndex++
        if (count > 300) break
      }
      preview.append(text.slice(last))
      msg.textContent = `匹配到 ${count} 处`
      msg.className = 'dt-msg ' + (count ? 'ok' : '')
    } catch (e) {
      preview.textContent = sample.value
      msg.textContent = '正则语法错误：' + (e instanceof Error ? e.message : String(e))
      msg.className = 'dt-msg err'
    }
  }
  pat.addEventListener('input', test)
  flags.addEventListener('input', test)
  sample.addEventListener('input', test)
  test()

  const row = el('div', 'dt-grid-2')
  const pBox = el('div'); pBox.append(el('label', '', '表达式'), pat)
  const fBox = el('div'); fBox.append(el('label', '', '标志位 (g/i/m)'), flags)
  row.append(pBox, fBox)
  card.append(row, el('label', '', '测试文本'), sample, el('label', '', '匹配高亮'), preview, msg)
  host.append(card)
}

function render(): void {
  const body = $('devtools-body')
  body.replaceChildren()

  const tabs = el('div', 'dt-tabs')
  for (const t of TABS) {
    const b = el('button', 'dt-tab' + (activeTool === t.id ? ' active' : '')) as HTMLButtonElement
    b.type = 'button'
    b.innerHTML = `${icon(t.icon)}<span>${t.label}</span>`
    b.addEventListener('click', () => { activeTool = t.id; render() })
    tabs.append(b)
  }
  body.append(tabs)

  const content = el('div')
  if (activeTool === 'json') renderJson(content)
  else if (activeTool === 'encode') renderEncode(content)
  else if (activeTool === 'time') renderTime(content)
  else if (activeTool === 'radix') renderRadixAndColor(content)
  else renderRegex(content)
  body.append(content)
}

export function initDevTools(): void {
  render()
}
