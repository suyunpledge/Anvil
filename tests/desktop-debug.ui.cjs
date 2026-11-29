// After packaging, run with node_modules/electron/dist/electron.exe tests/desktop-debug.ui.cjs
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

const area = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-desktop-debug-'))
const project = path.join(area, '中文 project')
fs.mkdirSync(project)
const file = path.join(project, '步进.cpp')
fs.writeFileSync(file, 'int add(int x) {\n  return x+1;\n}\nint main() {\n  int x=1;\n  x=add(x);\n  return x==2 ? 0 : 1;\n}\n')
app.setPath('userData', area)
const archive = path.resolve('dist/win-unpacked/resources/app.asar')
app.setAppPath(archive)
require(path.join(archive,'out/main/index.js'))

app.whenReady().then(async () => {
  const wc = BrowserWindow.getAllWindows()[0].webContents
  const read = fn => wc.executeJavaScript('('+fn+')()',true)
  async function wait(fn) {
    const deadline = Date.now()+25000
    do {
      if (await read(fn)) return
      await delay(75)
    } while (Date.now()<deadline)
    throw Error('Timed out: '+fn+' · '+await read(()=>[document.querySelector('#debug-status')?.textContent,document.querySelector('#ide-feedback')?.textContent].join(' ')))
  }
  async function drop(files) {
    for (const type of ['dragEnter','dragOver','drop']) {
      await wc.debugger.sendCommand('Input.dispatchDragEvent',{type,x:520,y:270,data:{items:[],files,dragOperationsMask:1}})
    }
  }
  function key(keyCode,shift=false) {
    const modifiers = shift ? ['shift'] : []
    for (const type of ['keyDown','keyUp']) wc.sendInputEvent({type,keyCode,modifiers})
  }
  const start = () => read(()=>[...document.querySelectorAll('.toolbox-command')]
    .find(button=>button.textContent.includes('调试当前 C/C++ 文件')).click())
  try {
    await wait(()=>document.querySelector('.toolbox-command'))
    wc.debugger.attach('1.3')
    await drop([project])
    await wait(async()=> (await window.ide.recentFolders()).lastFolder?.endsWith('中文 project'))
    await drop([file])
    await wait(async()=> (await window.ide.recentFolders()).lastFile?.endsWith('步进.cpp'))
    await read(()=>document.querySelector('#toolbox-toggle').click())
    await start()
    await wait(()=>document.querySelector('#debug-status').dataset.phase==='paused')
    assert.match(await read(()=>document.querySelector('#debug-location').textContent), /步进.cpp:5/)
    key('F10')
    await wait(()=>document.querySelector('#debug-location').textContent.includes('步进.cpp:6'))
    key('F11')
    await wait(()=>document.querySelector('#debug-location').textContent.includes('add'))
    key('F11',true)
    await wait(()=>document.querySelector('#debug-location').textContent.includes('main'))
    key('F5')
    await wait(()=>document.querySelector('#debug-status').dataset.phase==='ended')
    assert.equal(await read(()=>document.querySelector('#console-out').textContent.includes('—— 运行')),false)
    await start()
    await wait(()=>document.querySelector('#debug-status').dataset.phase==='paused')
    key('F5',true)
    await wait(()=>document.querySelector('#debug-status').textContent==='已停止调试')
    console.log('PASS native folder/file drop, stepping, continue and stop in packaged app')
    app.exit(0)
  } catch (error) { console.error(error); app.exit(1) }
})
