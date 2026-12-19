// Exercise the real packaged renderer with a temporary project, no models or personal settings.
const { app } = require('electron')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')
const { setTimeout: sleep } = require('node:timers/promises')
const { startPackaged, getTestWindow } = require('./packaged-electron.cjs')
const area = fs.mkdtempSync(path.join(os.tmpdir(), 'alcor-polish-'))
const dir = path.join(area, '示例 project'), md = path.join(dir, 'readme.md')
fs.mkdirSync(dir)
fs.writeFileSync(md, '# Alcor\n\n**preview**')
fs.writeFileSync(path.join(dir, 'sample.cpp'), 'int main() { return 0; }')
execFileSync('git', ['init','-q'], { cwd: dir, windowsHide: true })
fs.writeFileSync(path.join(area, 'settings.json'), JSON.stringify({
  lastFolder: dir, lastFile: md, recentFiles: [md], recentFolders: [dir]
}))
app.setPath('userData', area)
const originalPath = process.env.PATH
startPackaged()
// Git, unlike the bundled compilers, comes from the user's PATH.
process.env.PATH = originalPath
app.whenReady().then(async () => {
  const win = getTestWindow(), wc = win.webContents
  const read = fn => wc.executeJavaScript('(' + fn + ')()', true)
  async function until(fn) {
    const deadline = Date.now() + 45000
    while (Date.now() < deadline) {
      if (await read(fn)) return
      await sleep(120)
    }
    throw Error('Timed out: ' + fn + ' / ' + await read(() => document.querySelector('#git-body')?.innerText))
  }
  await until(() => document.querySelector('#tabstrip .tab.active')?.textContent.includes('readme.md'))
  await read(() => document.querySelector('#btn-preview').click())
  await until(() => document.querySelector('#preview-md strong')?.textContent === 'preview')
  await read(() => document.querySelector('[data-pane="git"]').click())
  await until(() => document.querySelectorAll('#git-body .git-row').length === 2)
  await read(() => document.querySelector('[data-pane="devtools"]').click())
  assert.equal(await read(() => {
    const field = document.querySelector('#devtools-body textarea')
    field.value = '{"ok":true}'
    document.querySelector('#devtools-body .dt-card .accent').click()
    return field.value
  }), JSON.stringify({ok:true}, null, 2))
  await read(() => [...document.querySelectorAll('.tree-item')].find(x => x.textContent.includes('sample.cpp')).click())
  await until(() => document.querySelector('#tabstrip .active')?.textContent.includes('sample.cpp'))
  assert.ok(await read(() => document.querySelector('#preview-pane').hidden && document.querySelector('#btn-preview').hidden))
  assert.equal(fs.readFileSync(md,'utf8'), '# Alcor\n\n**preview**')
  console.log('PASS packaged Git panel, JSON tool, Markdown preview and C++ tab switch')
  app.exit(0)
}).catch(err => { console.error(err); app.exit(1) })
