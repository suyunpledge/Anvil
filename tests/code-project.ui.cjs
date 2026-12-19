// Run after npm run build with node_modules/electron/dist/electron.exe tests/code-project.ui.cjs
const {app,BrowserWindow,dialog}=require('electron')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict')
const root=fs.mkdtempSync(path.join(os.tmpdir(),'anvil-code-panel-'))
const project=path.join(root,'project')
const profile=path.join(root,'profile')
for(const dir of [project,profile])fs.mkdirSync(dir)
for(const file of ['a.js','b.js'])fs.writeFileSync(path.join(project,file),'old\n')
app.setPath('userData',profile)
app.setAppPath(path.resolve(__dirname,'..'))
dialog.showOpenDialog=async()=>({canceled:false,filePaths:[project]})
const originalFetch=global.fetch
const outputs=[{read:['a.js','b.js']},{read:[],steps:[{file:'b.js',instruction:'adjust b'},{file:'a.js',instruction:'adjust a'}]},
  {changes:[{from:1,to:1,lines:['B']}]},{changes:[{from:1,to:1,lines:['A']}]}]
global.fetch=async(url,...args)=>{
  if(String(url).endsWith('/api/tags'))return Response.json({models:[{name:'panel-fixture'}]})
  if(String(url).endsWith('/api/ps'))return Response.json({models:[]})
  if(String(url).endsWith('/api/chat'))return Response.json({message:{content:JSON.stringify(outputs.shift())}})
  return originalFetch(url,...args)
}
app.on('browser-window-created',(_e,w)=>w.on('show',()=>w.hide()))
require('../out/main/index.js')
app.whenReady().then(async()=>{
  try{
    const win=BrowserWindow.getAllWindows()[0]
    const js=fn=>win.webContents.executeJavaScript('('+fn+')()',true)
    const wait=async fn=>{
      const end=Date.now()+25000
      while(Date.now()<end){if(await js(fn))return;await new Promise(r=>setTimeout(r,90))}
      throw Error('UI timeout '+fn+' '+await js(()=>document.getElementById('chat-status')?.textContent))
    }
    const click=id=>win.webContents.executeJavaScript('document.getElementById('+JSON.stringify(id)+').click()',true)
    await wait(()=>Boolean(document.querySelector('#project-select')))
    await js(()=>document.querySelector('[data-pane=anvil]').click())
    await wait(()=>document.querySelector('#chat-model')?.options.length)
    await click('project-select')
    await wait(()=>document.getElementById('target-kind').textContent==='授权项目')
    await js(()=>{document.getElementById('chat-input').value='Update the behavior';document.getElementById('chat-form').requestSubmit()})
    await wait(()=>!document.getElementById('chat-preview').hidden && !document.getElementById('chat-apply').disabled)
    assert.equal(fs.readFileSync(path.join(project,'b.js'),'utf8'),'old\n')
    assert.match(await js(()=>document.getElementById('chat-preview-file').textContent),/b\.js/)
    await click('chat-apply')
    await wait(()=>document.getElementById('chat-preview-file').textContent.includes('a.js')&&!document.getElementById('chat-apply').disabled)
    assert.equal(fs.readFileSync(path.join(project,'b.js'),'utf8'),'B\n')
    await click('chat-apply')
    await wait(()=>document.getElementById('chat-preview').hidden&&!document.getElementById('chat-undo').disabled)
    assert.equal(fs.readFileSync(path.join(project,'a.js'),'utf8'),'A\n')
    await click('chat-undo')
    await wait(()=>!document.getElementById('chat-undo').disabled && document.getElementById('chat-log').textContent.includes('已撤销'))
    await click('chat-undo')
    await wait(()=>document.getElementById('chat-undo').disabled&&!document.getElementById('chat-send').disabled)
    for(const file of ['a.js','b.js'])assert.equal(fs.readFileSync(path.join(project,file),'utf8'),'old\n')
    assert.equal(outputs.length,0)
    console.log('PASS Electron project selection, plan order, consecutive previews, confirmation and undo')
    app.quit()
  }catch(e){console.error(e);app.exit(1)}
})
