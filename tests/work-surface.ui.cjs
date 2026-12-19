// Run against the current build. An optional live model exercises the unscoped conversation.
const {app,BrowserWindow,dialog}=require('electron')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict')
const area=fs.mkdtempSync(path.join(os.tmpdir(),'anvil-work-surface-'))
const project=path.join(area,'项目资料'),file=path.join(area,'notes.cpp'),profile=path.join(area,'profile')
for(const dir of [profile, ...['收件箱','空目录','归档'].map(d=>path.join(project,d))]) fs.mkdirSync(dir,{recursive:true})
fs.writeFileSync(file,'int value = 1;\n')
fs.writeFileSync(path.join(project,'收件箱','合同.pdf'),'fixture')
fs.writeFileSync(path.join(project,'归档','合同.pdf'),'existing')
fs.writeFileSync(path.join(project,'项目说明.md'),'fixture')
app.setPath('userData',profile)
app.setAppPath(path.resolve(__dirname,'..'))
let folders=0
dialog.showOpenDialog=async(_w,options)=>{
  if(options.properties.includes('openDirectory')){folders++;return {canceled:false,filePaths:[project]}}
  return {canceled:false,filePaths:[file]}
}
const model=process.env.ANVIL_WORK_UI_LIVE_MODEL || 'work-ui-fixture'
const codeDefault='spark-x2.6-4b-agent-directory-work-v3:q4_k_m'
if(!process.env.ANVIL_WORK_UI_LIVE_MODEL){
  global.fetch=async(url,options)=>{
    if(String(url).endsWith('/api/tags'))return Response.json({models:[{name:model},{name:codeDefault},{name:'anvil-work-qwen3-5:4b-claude-v8'}]})
    if(String(url).endsWith('/api/ps'))return Response.json({models:[]})
    if(String(url).endsWith('/api/chat')){
      const body=JSON.parse(options.body)
      assert.equal(body.tools,undefined)
      if(body.format?.anyOf?.some(v=>v.properties.action.const==='group_extension'))
        return Response.json({message:{content:JSON.stringify({action:'group_extension'})}})
      return Response.json({message:{content:'可以按项目和日期命名。'}})
    }
    throw Error('Unexpected network request in offline Work test: '+String(url))
  }
}
// Keep the window hidden. Offscreen painting is only needed for snapshots.
const electron=require('electron'), Module=require('node:module'), originalLoad=Module._load
const paint=Boolean(process.env.ANVIL_WORK_UI_SHOTS)
let testWindow
class TestWindow extends BrowserWindow {
  constructor(options){super({...options,show:false,webPreferences:{...options.webPreferences,offscreen:paint,backgroundThrottling:false}});testWindow=this;if(paint)this.webContents.setFrameRate(8)}
  show(){}
  focus(){}
}
Module._load=function(name,...rest){
  if(name==='electron')return new Proxy(electron,{get:(target,key)=>key==='BrowserWindow'?TestWindow:target[key]})
  return originalLoad.call(this,name,...rest)
}
try {
  if (process.env.ANVIL_TEST_RESOURCES) require('./packaged-electron.cjs').startPackaged({ hide: false, offline: false })
  else require('../out/main/index.js')
} finally {Module._load=originalLoad}
app.whenReady().then(async()=>{
  const win=testWindow,wc=win.webContents
  win.setSize(1280,820)
  const js=(fn,arg)=>wc.executeJavaScript('('+fn+')('+JSON.stringify(arg??null)+')',true)
  const wait=async(fn,arg)=>{
    const end=Date.now()+90000
    while(Date.now()<end){if(await js(fn,arg))return;await new Promise(r=>setTimeout(r,80))}
    throw Error('UI timeout '+fn+' · '+await js(()=>document.querySelector('#chat-status')?.textContent))
  }
  const click=id=>js(id=>document.getElementById(id).click(),id)
  const submit=text=>js(text=>{document.querySelector('#chat-input').value=text;document.querySelector('#chat-form').requestSubmit()},text)
  const shot=async name=>{
    if(!process.env.ANVIL_WORK_UI_SHOTS)return
    await js(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    await new Promise(resolve=>setTimeout(resolve,220))
    const image=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{wc.removeListener('paint',paint);reject(Error('未收到界面绘制 '+name))},5000)
      function paint(_event,_rect,image){clearTimeout(timer);resolve(image)}
      wc.once('paint',paint);wc.invalidate()
    })
    fs.writeFileSync(path.join(process.env.ANVIL_WORK_UI_SHOTS,name+'.png'),image.toPNG())
  }
  try{
    await wait(()=>!!document.getElementById('chat-select'))
    await click('btn-openfile')
    await wait(()=>document.querySelector('#tabstrip .tab.active')?.textContent.includes('notes.cpp'))
    wc.setBackgroundThrottling(false)
    if(paint)wc.startPainting()
    wc.debugger.attach()
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true})
    await js(()=>document.querySelector('#editor .monaco-editor textarea').focus())
    await wc.insertText('// draft ')
    await wait(()=>document.querySelector('#tabstrip .active .dirty')?.textContent==='●')
    await click('btn-work')
    await wait(()=>!document.getElementById('work-surface').hidden && !document.querySelector('#work-back').disabled && document.querySelector('#chat-model').options.length)
    assert.equal(await js(()=>getComputedStyle(document.querySelector('#main')).display),'none')
    if(!process.env.ANVIL_WORK_UI_LIVE_MODEL){
      assert.equal(await js(()=>document.getElementById('chat-model').value),model)
      assert.ok(await js(()=>Array.from(document.getElementById('chat-model').options).some(o=>o.text.includes('千问 V8')&&o.text.includes('试用'))))
    }
    await js(model=>{const el=document.getElementById('chat-model');el.value=model;el.dispatchEvent(new Event('change'))},model)
    assert.equal(await js(()=>document.getElementById('chat-model').value),model)
    assert.equal(await js(async()=>{try{await window.ide.workWorkspace();return true}catch{return false}}),false)
    await shot('work-start')
    await submit('请用一句话建议如何给资料命名。')
    await wait(()=>document.querySelector('#chat-log [data-role=bot] p')?.textContent.trim() && !document.querySelector('#chat-select').disabled)
    assert.equal(folders,0)
    await click('chat-select')
    await wait(()=>document.querySelector('#work-entries').textContent.includes('空目录') && !document.querySelector('#chat-select').disabled)
    assert.equal(folders,1)
    assert.ok(await js(()=>document.querySelector('#chat-log [data-role=bot]')!==null))
    await js(()=>{const f=document.querySelector('#work-filter');f.value='合同';f.dispatchEvent(new Event('input'))})
    assert.equal(await js(()=>document.querySelectorAll('.work-file-entry').length),2)
    await js(()=>[...document.querySelectorAll('.work-file-entry')].find(b=>b.textContent.includes('收件箱')).click())
    assert.match(await js(()=>document.querySelector('#chat-input').value),/收件箱\/合同\.pdf/)
    await click('work-parent')
    await js(()=>[...document.querySelectorAll('.work-file-entry')].find(b=>b.textContent.includes('空目录')).click())
    assert.match(await js(()=>document.querySelector('#work-index-status').textContent),/为空/)
    await click('work-parent')
    await submit('把收件箱/合同.pdf 和 项目说明.md 移入「归档」。')
    await wait(()=>!document.querySelector('#chat-preview').hidden && !document.querySelector('#chat-apply').disabled)
    await js(()=>document.querySelector('#work-moves .work-include').click())
    await wait(()=>document.querySelector('#work-moves .work-include:not(:checked)') && !document.querySelector('#chat-apply').disabled)
    assert.match(await js(()=>document.querySelector('#chat-apply').textContent),/确认跳过/)
    await js(()=>{const s=document.querySelector('#work-bulk-choice');s.value='rename';s.dispatchEvent(new Event('change'))})
    await wait(()=>document.querySelector('#work-moves').textContent.includes('合同 (1).pdf') && !document.querySelector('#chat-apply').disabled)
    assert.ok(await js(()=>document.querySelector('#work-back').disabled))
    assert.ok(fs.existsSync(path.join(project,'收件箱','合同.pdf')))
    await shot('work-preview')
    await click('chat-apply')
    await wait(()=>!document.getElementById('chat-undo').disabled)
    assert.ok(fs.existsSync(path.join(project,'归档','合同 (1).pdf')))
    assert.equal(fs.readFileSync(path.join(project,'项目说明.md'),'utf8'),'fixture')
    await js(()=>{const f=document.querySelector('#work-filter');f.value='合同 (1)';f.dispatchEvent(new Event('input'))})
    assert.match(await js(()=>document.getElementById('work-entries').textContent),/归档/)
    await click('chat-undo')
    await wait(()=>document.getElementById('chat-undo').disabled && !document.getElementById('chat-select').disabled && document.getElementById('work-index-status').textContent.includes('没有匹配'))
    assert.equal(fs.readFileSync(path.join(project,'收件箱','合同.pdf'),'utf8'),'fixture')
    assert.equal(fs.readFileSync(path.join(project,'归档','合同.pdf'),'utf8'),'existing')
    if(!process.env.ANVIL_WORK_UI_LIVE_MODEL){
      await submit('把所有文件按扩展名整理。')
      await wait(()=>document.querySelectorAll('.work-group select').length===3 && !document.getElementById('chat-apply').disabled)
      const changeGroup=(folder,source='项目说明.md')=>js(({folder,source})=>{
        const select=document.querySelector(`.work-group select[aria-label="${source} 的目标分组"]`)
        select.selectedIndex=Array.from(select.options).findIndex(o=>o.text===folder)
        select.dispatchEvent(new Event('change'))
      },{folder,source})
      assert.ok(await js(()=>!!document.getElementById('work-bulk-choice')))
      await changeGroup('md','收件箱/合同.pdf')
      await wait(()=>!document.getElementById('work-bulk-choice') && !document.getElementById('chat-apply').disabled)
      await changeGroup('pdf','收件箱/合同.pdf')
      await wait(()=>document.getElementById('work-bulk-choice') && !document.getElementById('chat-apply').disabled)
      await changeGroup('pdf')
      await wait(()=>document.querySelector('#work-moves').textContent.includes('pdf/项目说明.md') && !document.getElementById('chat-apply').disabled)
      await changeGroup('md')
      await wait(()=>document.querySelector('#work-moves').textContent.includes('md/项目说明.md') && !document.getElementById('chat-apply').disabled)
      await changeGroup('pdf')
      await wait(()=>document.querySelector('#work-moves').textContent.includes('pdf/项目说明.md') && !document.getElementById('chat-apply').disabled)
      assert.ok(fs.existsSync(path.join(project,'项目说明.md')))
      await click('chat-apply')
      await wait(()=>!document.getElementById('chat-undo').disabled)
      assert.equal(fs.readFileSync(path.join(project,'pdf','项目说明.md'),'utf8'),'fixture')
      await click('chat-undo')
      await wait(()=>document.getElementById('chat-undo').disabled && !document.getElementById('chat-select').disabled)
      assert.equal(fs.readFileSync(path.join(project,'项目说明.md'),'utf8'),'fixture')
      assert.equal(fs.readFileSync(path.join(project,'收件箱','合同.pdf'),'utf8'),'fixture')
      assert.equal(fs.readFileSync(path.join(project,'归档','合同.pdf'),'utf8'),'existing')
    }
    win.setSize(970,650)
    await wait(()=>getComputedStyle(document.getElementById('work-browser-toggle')).display!=='none')
    await click('work-browser-toggle')
    assert.ok(await js(()=>document.getElementById('work-browser').getBoundingClientRect().width>0))
    await click('work-browser-close')
    await js(()=>{const input=document.getElementById('chat-input');input.value='下次继续';input.focus();input.dispatchEvent(new KeyboardEvent('keydown',{key:'w',ctrlKey:true,bubbles:true,cancelable:true}))})
    await click('work-back')
    await wait(()=>document.getElementById('work-surface').hidden && !document.getElementById('chat-mode').disabled)
    if(!process.env.ANVIL_WORK_UI_LIVE_MODEL)assert.equal(await js(()=>document.getElementById('chat-model').value),codeDefault)
    assert.match(await js(()=>document.querySelector('#tabstrip .tab.active').textContent),/notes.cpp.*●/)
    assert.equal(fs.readFileSync(file,'utf8'),'int value = 1;\n')
    assert.equal(await js(async()=>{try{await window.ide.workWorkspace();return true}catch{return false}}),false)
    await js(()=>document.querySelector('.side-tab[data-mode=work]').click())
    await wait(()=>!document.getElementById('work-surface').hidden && !document.getElementById('chat-mode').disabled)
    assert.equal(await js(()=>document.getElementById('chat-input').value),'下次继续')
    assert.equal(await js(()=>document.getElementById('chat-model').value),model)
    assert.equal(await js(()=>document.getElementById('work-entries').childElementCount),0)
    console.log('PASS Work standalone chat, authorized inventory, filters, conflict preview, apply, undo, compact view and Code draft restoration: '+model)
    app.exit(0)
  }catch(error){console.error(error);app.exit(1)}
})
