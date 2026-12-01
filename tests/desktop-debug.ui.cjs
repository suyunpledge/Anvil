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
fs.writeFileSync(file, 'int add(int x) {\n  return x+1;\n}\nint main() {\n  int x=1, delta=2;\n  x=add(x);\n  return x==2 ? 0 : 1;\n}\n')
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
    throw Error('Timed out: '+fn+' · '+await read(()=>[document.querySelector('#debug-status')?.textContent,document.querySelector('#ide-feedback')?.textContent,document.querySelector('#debug-output')?.textContent,document.querySelector('#debug-input')?.value,document.activeElement?.id].join(' | ')))
  }
  async function drop(files) {
    for (const type of ['dragEnter','dragOver','drop']) {
      await wc.debugger.sendCommand('Input.dispatchDragEvent',{type,x:520,y:270,data:{items:[],files,dragOperationsMask:1}})
    }
  }
  function key(keyCode,shift=false,ctrl=false) {
    const modifiers = [...(shift ? ['shift'] : []), ...(ctrl ? ['control'] : [])]
    for (const type of ['keyDown','keyUp']) wc.sendInputEvent({type,keyCode,modifiers})
  }
  const start = () => read(()=>[...document.querySelectorAll('.toolbox-command')]
    .find(button=>button.textContent.includes('调试当前 C/C++ 文件')).click())
  const watchValues = () => read(()=>Object.fromEntries([...document.querySelectorAll('#watch-list li')]
    .map(row=>[row.firstElementChild.textContent,row.children[1].textContent])))
  async function addWatch(expression) {
    await wc.executeJavaScript('document.querySelector("#watch-expression").value='+JSON.stringify(expression))
    await read(()=>document.querySelector('#watch-form').requestSubmit())
    await wait(()=>!document.querySelector('#watch-add').disabled)
    assert.ok(Object.hasOwn(await watchValues(),expression))
  }
  try {
    await wait(()=>document.querySelector('.toolbox-command'))
    wc.debugger.attach('1.3')
    await read(()=>{ window.testRendererErrors=[]; window.addEventListener('unhandledrejection',e=>window.testRendererErrors.push(String(e.reason?.stack||e.reason))) })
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
    await addWatch('delta')
    assert.equal((await watchValues()).delta,'2')
    key('F11')
    await wait(()=>document.querySelector('#debug-location').textContent.includes('add'))
    assert.equal((await watchValues()).delta,'不可用')
    key('F11',true)
    await wait(()=>document.querySelector('#debug-location').textContent.includes('main'))
    assert.equal((await watchValues()).delta,'2')
    await read(()=>document.querySelector('#watch-list button').click())
    await wait(()=>!document.querySelector('#watch-list li'))
    key('F5')
    await wait(()=>document.querySelector('#debug-status').dataset.phase==='ended')
    assert.equal(await read(()=>document.querySelector('#console-out').textContent.includes('—— 运行')),false)
    await start()
    await wait(()=>document.querySelector('#debug-status').dataset.phase==='paused')
    key('F5',true)
    await wait(()=>document.querySelector('#debug-status').textContent==='已停止调试')
    if (process.env.ANVIL_RGB_SOURCE) {
      const rgb = fs.realpathSync(process.env.ANVIL_RGB_SOURCE)
      const original = fs.readFileSync(rgb)
      await drop([rgb])
      await wait(async()=> (await window.ide.recentFolders()).lastFile?.endsWith('1.1.cpp'))
      await start()
      await wait(()=>document.querySelector('#debug-status').dataset.phase==='paused')
      assert.match(await read(()=>document.querySelector('#debug-location').textContent), /1\.1\.cpp:8\b/)
      for (const expr of ['r','g','b','L','r + g + b']) await addWatch(expr)
      key('F10')
      await wait(()=>document.querySelector('#debug-location').textContent.includes('1.1.cpp:9'))
      await wait(()=>document.querySelector('#debug-output').textContent.includes('请输入RGB数值'))
      key('F10')
      await wait(()=>document.querySelector('#debug-status').dataset.phase==='running')
      assert.equal(await read(()=>document.querySelector('#watch-add').disabled),true)
      assert.ok(Object.values(await watchValues()).every(value=>value==='—'))
      assert.equal(await read(()=>document.querySelector('#debug-console').getBoundingClientRect().height>0),true)
      await read(()=>document.querySelector('#debug-input').focus())
      await wc.insertText('1 2 0')
      assert.equal(await read(()=>document.querySelector('#debug-input').value),'1 2 0')
      await wc.debugger.sendCommand('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'})
      await wc.debugger.sendCommand('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13})
      await wait(()=>document.querySelector('#debug-location').textContent.includes('1.1.cpp:10'))
      const vars=await read(()=>Object.fromEntries([...document.querySelectorAll('#debug-values dt')].map(dt=>[dt.textContent,dt.nextElementSibling.textContent])))
      assert.deepEqual([vars.r,vars.g,vars.b],['1','2','0'])
      const rgbWatches=await watchValues()
      assert.deepEqual([rgbWatches.r,rgbWatches.g,rgbWatches.b,rgbWatches['r + g + b']],['1','2','0','3'])
      await read(()=>[...document.querySelectorAll('.toolbox-command')].find(b=>b.textContent.includes('跳转到行')).click())
      await wait(()=>document.activeElement?.closest('.quick-input-widget'))
      await wc.insertText('45')
      key('Enter')
      await wait(()=>!document.activeElement?.closest('.quick-input-widget'))
      key('F10',false,true)
      await wait(()=>document.querySelector('#debug-location').textContent.includes('1.1.cpp:45'))
      key('F10')
      await wait(()=>document.querySelector('#debug-status').dataset.phase==='paused' && !document.querySelector('#debug-location').textContent.includes(':45'))
      const brightness=(await watchValues()).L
      assert.ok(Math.abs(Number(brightness)-1.473)<1e-12,brightness)
      console.log('PASS RGB watches: r=1 g=2 b=0 sum=3 L='+brightness)
      key('F5')
      await wait(()=>document.querySelector('#debug-status').dataset.phase==='ended')
      const log=await read(()=>document.querySelector('#debug-output').textContent)
      for(const value of ['合法颜色','混合色','亮度L=1.5','亮度等级：暗']) assert.ok(log.includes(value),log)
      assert.equal(await read(()=>document.querySelector('#debug-input').disabled),true)
      const expected = '请输入RGB数值：1 2 0\n合法颜色\n混合色\n亮度L=1.5\n亮度等级：暗'
      async function verify(expectedOutput) {
        await read(()=>[...document.querySelectorAll('.toolbox-command')].find(b=>b.textContent.includes('验证运行')).click())
        await wait(()=>document.querySelector('#verify-dialog').open)
        await wc.executeJavaScript('document.querySelector("#verify-input").value="1 2 0";document.querySelector("#verify-expected").value='+JSON.stringify(expectedOutput))
        await read(()=>document.querySelector('#verify-dialog button[value="run"]').click())
        await wait(()=>!document.querySelector('#verify-dialog').open && /验证(失败|通过)/.test(document.querySelector('#console-out').textContent))
        return read(()=>document.querySelector('#console-out').textContent)
      }
      assert.match(await verify(expected),/验证通过/)
      assert.match(await verify(expected.replace('1.5','9.9')),/第 4 行不同/)
      await read(()=>document.querySelector('#console-out button').click())
      await wait(()=>document.querySelector('#chat-input').value.includes('第 4 行不同'))
      assert.match(await read(()=>document.querySelector('#chat-input').value),/1\.1\.cpp/)
      console.log('PASS RGB run to cursor, verification pass, mismatch at line 4, and AI draft')
      assert.deepEqual(fs.readFileSync(rgb),original)
      console.log('PASS RGB bottom console, line 10 variables and final output:',JSON.stringify(log))
    }
    assert.deepEqual(await read(()=>window.testRendererErrors),[])
    console.log('PASS native folder/file drop, stepping, continue and stop in packaged app')
    app.exit(0)
  } catch (error) { console.error(error); app.exit(1) }
})
