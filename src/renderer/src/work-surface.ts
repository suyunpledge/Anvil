import { $, el } from './core'
import { fileBadge } from './icons'
import './work-surface.css'

type Entry = {path:string; name:string; directory:boolean; parent:string}
const pageSize = 100

export function initWorkSurface(insertPath:(path:string)=>void) {
  const shell=$('work-surface')
  const pane=$('pane-anvil')
  const filter=$('work-filter') as HTMLInputElement
  const parent=$('work-parent') as HTMLButtonElement
  const toggle=$('work-browser-toggle')
  const placements=[
    ['.chat-config','work-model-slot'],['.chat-target','work-scope'],['.chat-permission','work-scope'],
    ['#chat-intro','work-stream'],['#chat-log','work-stream'],['#chat-preview','work-stream'],
    ['#chat-status','work-compose'],['#chat-form','work-compose']
  ].map(([selector,slot])=>{
    const node=pane.querySelector<HTMLElement>(selector)!
    const anchor=document.createComment('code layout')
    node.before(anchor)
    return {node,anchor,slot:$(slot)}
  })
  let root='', folder='', entries:Entry[]=[], limit=pageSize, message=''
  function drawer(open:boolean) {
    shell.classList.toggle('browser-open',open)
    toggle.setAttribute('aria-expanded',String(open))
  }
  toggle.onclick=()=>drawer(!shell.classList.contains('browser-open'))
  $('work-browser-close').onclick=()=>{drawer(false);toggle.focus()}
  function render() {
    const query=filter.value.trim().toLocaleLowerCase()
    const matches=entries.filter(e=>query?e.path.toLocaleLowerCase().includes(query):e.parent===folder)
    filter.disabled=!root
    parent.disabled=!folder && !query
    $('work-location').textContent=query?'搜索结果':folder || (root?'根目录':'')
    const list=$('work-entries')
    list.replaceChildren()
    for(const e of matches.slice(0,limit)){
      const item=document.createElement('button')
      item.type='button'
      item.className='work-file-entry'
      item.innerHTML=fileBadge(e.name,e.directory)
      item.append(el('span','work-file-entry-name',query?e.path:e.name))
      item.title=e.directory?'打开目录 '+e.path:'将相对路径加入消息 '+e.path
      item.onclick=()=>{
        if(e.directory){folder=e.path;filter.value='';limit=pageSize;render();parent.focus()}
        else {drawer(false);insertPath(e.path)}
      }
      list.append(item)
    }
    if(matches.length>limit){
      const more=el('button','mini-btn work-more','显示更多') as HTMLButtonElement
      more.onclick=()=>{limit+=pageSize;render();list.querySelectorAll<HTMLButtonElement>('.work-file-entry')[limit-pageSize]?.focus()}
      list.append(more)
    }
    $('work-index-status').textContent=message || (!root?'授权目录后，可在此浏览文件。':matches.length?
      (query?'找到 ':'当前目录 ')+matches.length+' 项':query?'没有匹配的文件或目录':'此目录为空')
  }
  filter.oninput=()=>{limit=pageSize;render()}
  parent.onclick=()=>{
    if(filter.value) filter.value=''
    else folder=folder.split('/').slice(0,-1).join('/')
    limit=pageSize;render()
  }
  function reset() {
    root=folder=message=filter.value=''
    entries=[];limit=pageSize;render()
  }
  async function refresh(path:string) {
    if(root!==path) reset()
    root=path
    message='正在读取目录…'
    render()
    try{
      const index=await window.ide.workWorkspace()
      if(root!==path) return
      entries=[...index.directories.map(p=>({path:p,directory:true})),...index.files.map(p=>({path:p,directory:false}))]
        .map(e=>{const last=e.path.lastIndexOf('/');return {...e,name:e.path.slice(last+1),parent:last<0?'':e.path.slice(0,last)}})
        .sort((a,b)=>Number(b.directory)-Number(a.directory)||a.path.localeCompare(b.path,'zh-CN',{numeric:true}))
      if(folder && !index.directories.includes(folder)) folder=''
      message=''
    }catch(error){
      if(root!==path) return
      entries=[]
      message=String(error).replace(/^Error: Error invoking remote method '[^']+': (?:Error: )?/, '')
    }
    render()
  }
  function show(on:boolean) {
    for(const {node,anchor,slot} of placements){
      if(on) slot.append(node)
      else anchor.after(node)
    }
    shell.hidden=!on
    $('work-back').hidden=!on
    $('app').classList.toggle('work-mode',on)
    $('titlebar').querySelector('.brand-tag')!.textContent=on?'Work':'Code'
    drawer(false)
    if(!on) reset()
  }
  reset()
  return {show,reset,refresh,drawer}
}
