require('tsx/cjs')
const fs=require('node:fs/promises'), os=require('node:os'), path=require('node:path'), vm=require('node:vm')
const Module=require('node:module')
const handlers=new Map()
let chosen='',privateDir=''
const originalLoad=Module._load
Module._load=function(name,...args){
  if(name==='electron') return {app:{getPath:k=>path.join(privateDir,k),getAppPath:()=>__dirname},
    dialog:{showOpenDialog:async()=>({canceled:false,filePaths:[chosen]})},ipcMain:{handle:(k,f)=>handlers.set(k,f)}}
  return originalLoad.call(this,name,...args)
}
const {registerChat}=require('../src/main/chat-host.ts')
Module._load=originalLoad
const invoke=(key,...args)=>handlers.get(key)(null,...args)
const assert=require('node:assert/strict')
let calls=[]
const fetchLocal=global.fetch
global.fetch=async(url,init)=>{
  const start=Date.now(),res=await fetchLocal(url,init)
  if(String(url).endsWith('/api/chat') && res.ok){
    const req=JSON.parse(init.body),result=await res.clone().json()
    calls.push({stage:Object.keys(req.format.properties).join('+'),seconds:+((Date.now()-start)/1000).toFixed(2),
      tokens:result.eval_count,end:result.done_reason})
    if (['entry','inputs','format','assignment','channel','vocabulary','role','first','layout','value'].some(key=>key in req.format.properties) && result.done_reason!=='length') {
      try {
        const request=JSON.parse(req.messages[1].content)
        Object.assign(calls.at(-1),{target:request.current ?? request.definition ?? request.moduleToIdentify?.module,choice:JSON.parse(result.message.content)})
      } catch {}
    }
  }
  return res
}

const fee={
  goal:'夜间订单的固定服务费统一调整为 7。报价应实时采用同一费率来源，收据应使用报价结果，夜间显示格式为“夜间应付=<总金额>”。保留日间行为和既有接口。',
  files:{
    'core/tariff.js':'exports.dayFee = () => 2\nexports.nightFee = () => 4\n',
    'sales/amount.js':"const tariff = require('../core/tariff')\nexports.dayTotal = n => n + 2\nexports.nightTotal = n => n + 4\n",
    'ui/slip.js':"const amount = require('../sales/amount')\nexports.daySlip = n => 'DAY:' + (n + 2)\nexports.nightSlip = n => 'N:' + (n + 4)\n",
    'archive/tariff.js':'exports.nightFee = () => 4\n',
    'support/status.js':"exports.status = () => 'ready'\n"},
  expected:['core/tariff.js','sales/amount.js','ui/slip.js'],
  checks:[
    ["load('core/tariff.js').nightFee() === 7",'新费率'],
    ["load('sales/amount.js').nightTotal(10) === 17",'报价'],
    ["load('ui/slip.js').nightSlip(5) === '夜间应付=12'",'收据'],
    ["(load('core/tariff.js').nightFee=()=>41,load('sales/amount.js').nightTotal(3)===44)",'报价使用真实上游'],
    ["(load('sales/amount.js').nightTotal=n=>n*7,load('ui/slip.js').nightSlip(4)==='夜间应付=28')",'收据使用真实上游'],
    ["load('core/tariff.js').dayFee()===2 && load('sales/amount.js').dayTotal(5)===7 && load('ui/slip.js').daySlip(5)==='DAY:7'",'日间行为']
  ]
}
const shipping={
  goal:'海外寄件标签改用 EXP/ 前缀，运单号原样保留。面向客户的导出列应实时使用标签生成结果并显示为 OUT[完整标签]。保持国内标签、国内展示以及历史报表兼容。',
  files:{
    'policy/markers.js':"exports.home = () => 'D-'\nexports.abroad = () => 'X-'\n",
    'lib/sticker.js':"const markers = require('../policy/markers')\nexports.local = code => 'D-' + code\nexports.overseas = code => 'X-' + code\n",
    'views/column.js':"const sticker = require('../lib/sticker')\nexports.domestic = code => 'LOCAL:' + sticker.local(code)\nexports.exported = code => 'X-' + code\n",
    'legacy/column.js':"exports.exported = code => 'X-' + code\n",
    'policy/channel.js':"exports.overseas = () => 'mail'\n"},
  expected:['policy/markers.js','lib/sticker.js','views/column.js'],
  checks:[
    ["load('policy/markers.js').abroad()==='EXP/'",'前缀'],
    ["load('lib/sticker.js').overseas('qX')==='EXP/qX'",'标签'],
    ["load('views/column.js').exported('qX')==='OUT[EXP/qX]'",'展示'],
    ["(load('policy/markers.js').abroad=()=>'ALT/',load('lib/sticker.js').overseas('Q')==='ALT/Q')",'标签使用真实上游'],
    ["(load('lib/sticker.js').overseas=x=>'TEST'+x,load('views/column.js').exported('9')==='OUT[TEST9]')",'展示使用真实上游'],
    ["load('policy/markers.js').home()==='D-' && load('views/column.js').domestic('K')==='LOCAL:D-K' && load('lib/sticker.js').local('Q')==='D-Q'",'国内行为']
  ]
}
const dispatch={
  goal:'加急工单的响应时限统一缩短至 6 小时。客服列表和通知渠道都要动态采用同一规则，分别显示 P:<小时> 和“<小时>h”；值班总览组合这两个渠道当前的结果，用竖线隔开。常规工单和旧版导出继续兼容。',
  files:{
    'domain/window.js':'exports.normal = () => 24\nexports.rush = () => 12\n',
    'channels/grid.js':"const clock = require('../domain/window')\nexports.normal = () => 'N:24'\nexports.rush = () => 'P:12'\n",
    'channels/pager.js':"const clock = require('../domain/window')\nexports.normal = () => '24h'\nexports.rush = () => '12h'\n",
    'desk/summary.js':"const grid = require('../channels/grid')\nconst pager = require('../channels/pager')\nexports.normal = () => grid.normal() + '|' + pager.normal()\nexports.rush = () => 'P:12|12h'\n",
    'export/v1.js':"exports.rush = () => 'P:12|12h'\n",
    'domain/timezone.js':"exports.normal = () => 'UTC'\n"},
  expected:['domain/window.js','channels/grid.js','channels/pager.js','desk/summary.js'],
  checks:[
    ["load('domain/window.js').rush()===6 && load('desk/summary.js').rush()==='P:6|6h'",'总览格式和时限'],
    ["(load('domain/window.js').rush=()=>17,load('channels/grid.js').rush()==='P:17')",'客服列表使用规则'],
    ["(load('domain/window.js').rush=()=>35,load('channels/pager.js').rush()==='35h')",'通知使用规则'],
    ["(load('channels/grid.js').rush=()=>'AAA',load('channels/pager.js').rush=()=>'BBB',load('desk/summary.js').rush()==='AAA|BBB')",'总览使用两个真实渠道'],
    ["load('desk/summary.js').normal()==='N:24|24h' && load('domain/window.js').normal()===24",'常规行为']
  ]
}
const museum={
  goal:'夜场闭馆提醒的提前量改为 45 分钟。现场立牌和语音播报都动态取当前提前量，立牌显示“还剩<分钟>分”，语音显示“T-<分钟>”。观众页按语音在前、立牌在后的顺序，用斜杠 / 拼接两个渠道当前的输出。日场及历史导出原样保留。',
  files:{
    'visitors/card.js':"const sign = require('../lobby/sign')\nconst audio = require('../sound/track')\nexports.dayView = () => sign.dayText()\nexports.lateView = () => '还剩20分;T-20'\n",
    'sound/track.js':"const timing = require('../calendar/bell')\nexports.dayCue = () => 'D10'\nexports.eveningCue = () => 'T-20'\n",
    'calendar/bell.js':'exports.dayLead = () => 10\nexports.closeLead = () => 20\n',
    'lobby/sign.js':"const schedule = require('../calendar/bell')\nexports.dayText = () => '日场'\nexports.closingText = () => '还剩20分'\n",
    'historical/card.js':"const sign = require('../lobby/sign')\nconst audio = require('../sound/track')\nexports.dayView = () => sign.dayText() + audio.dayCue()\nexports.lateView = () => '还剩20分;T-20'\n",
    'calendar/zone.js':"exports.label = () => 'Asia/Shanghai'\n"},
  expected:['calendar/bell.js','sound/track.js','lobby/sign.js','visitors/card.js'],
  checks:[
    ["load('calendar/bell.js').closeLead()===45 && load('visitors/card.js').lateView()==='T-45/还剩45分'",'新规则、分隔符和显示顺序'],
    ["(load('calendar/bell.js').closeLead=()=>13,load('lobby/sign.js').closingText()==='还剩13分')",'立牌动态取规则'],
    ["(load('calendar/bell.js').closeLead=()=>72,load('sound/track.js').eveningCue()==='T-72')",'语音动态取规则'],
    ["(load('sound/track.js').eveningCue=()=>'VOICE',load('lobby/sign.js').closingText=()=>'SIGN',load('visitors/card.js').lateView()==='VOICE/SIGN')",'观众页组合真实渠道'],
    ["load('calendar/bell.js').dayLead()===10 && load('visitors/card.js').dayView()==='日场' && load('sound/track.js').dayCue()==='D10' && load('historical/card.js').lateView()==='还剩20分;T-20'",'日场与历史兼容']
  ]
}
const coldchain={
  goal:'冷藏运输的告警温度阈值调整到 -8 度。仓库屏和司机短信实时采用同一阈值，仓库屏显示“冷柜[<温度>℃]”，短信显示“COLD=<温度>”。巡检摘要先列短信再列仓库屏，中间用空格分隔这两个渠道的输出。常温线路及历史快照保持兼容。',
  files:{
    'ops/inspection.js':"const wall = require('../warehouse/display')\nconst phone = require('../fleet/message')\nexports.ambientReport = () => wall.ambientLine()\nexports.chilledReport = () => '柜:-12;ALM-12'\n",
    'fleet/message.js':"const sensor = require('../settings/threshold')\nexports.ambientAlert = () => 'AM16'\nexports.chillAlert = () => 'ALM-12'\n",
    'settings/threshold.js':'exports.chillLimit = () => -12\nexports.ambientLimit = () => 16\n',
    'warehouse/display.js':"const limits = require('../settings/threshold')\nexports.refrigeratedLine = () => '柜:-12'\nexports.ambientLine = () => '常温'\n",
    'archive/inspection.js':"const wall = require('../warehouse/display')\nconst phone = require('../fleet/message')\nexports.chilledReport = () => '柜:-12;ALM-12'\nexports.ambientReport = () => wall.ambientLine() + phone.ambientAlert()\n",
    'fleet/shift.js':"exports.label = () => 'night'\n"},
  expected:['settings/threshold.js','fleet/message.js','warehouse/display.js','ops/inspection.js'],
  checks:[
    ["load('settings/threshold.js').chillLimit()===-8 && load('ops/inspection.js').chilledReport()==='COLD=-8 冷柜[-8℃]'",'负值、新样式和拼接顺序'],
    ["(load('settings/threshold.js').chillLimit=()=>-19,load('warehouse/display.js').refrigeratedLine()==='冷柜[-19℃]')",'仓库屏使用规则'],
    ["(load('settings/threshold.js').chillLimit=()=>2,load('fleet/message.js').chillAlert()==='COLD=2')",'短信使用规则'],
    ["(load('fleet/message.js').chillAlert=()=>'M',load('warehouse/display.js').refrigeratedLine=()=>'W',load('ops/inspection.js').chilledReport()==='M W')",'摘要组合真实渠道'],
    ["load('settings/threshold.js').ambientLimit()===16 && load('ops/inspection.js').ambientReport()==='常温' && load('fleet/message.js').ambientAlert()==='AM16' && load('archive/inspection.js').chilledReport()==='柜:-12;ALM-12'",'常温及历史快照']
  ]
}
const ferry={
  goal:'夜航停止登船的提前量改到 7 分钟。码头牌和电子票都从共享规则动态取值，码头牌显示“泊位(<分钟>)”，电子票显示“票/<分钟>”。旅客提示把两个渠道的实时结果用分号连接，电子票在前、码头牌在后。白班和旧版导出保留原样。',
  files:{
    'sail/cutoff.js':'exports.night = () => 18\nexports.day = () => 4\n',
    'harbor/board.js':"const timetable = require('../sail/cutoff')\nexports.day = () => 'open'\nexports.last = () => '泊位(18)'\n",
    'booking/pass.js':"const policy = require('../sail/cutoff')\nexports.evening = () => '票/18'\nexports.day = () => 'ok'\n",
    'travel/notice.js':"const screen = require('../harbor/board')\nconst pass = require('../booking/pass')\nexports.day = () => pass.day()\nexports.night = () => '泊位(18)+票/18'\n",
    'legacy/notice.js':"const pass = require('../booking/pass')\nconst screen = require('../harbor/board')\nexports.night = () => '泊位(18)+票/18'\n",
    'sail/tide.js':"exports.night = () => 'low'\n"
  },
  expected:['sail/cutoff.js','booking/pass.js','harbor/board.js','travel/notice.js'],
  checks:[
    ["load('sail/cutoff.js').night()===7 && load('travel/notice.js').night()==='票/7;泊位(7)'",'夜航规则和顺序'],
    ["(load('sail/cutoff.js').night=()=>23,load('harbor/board.js').last()==='泊位(23)')",'码头牌读取实时规则'],
    ["(load('sail/cutoff.js').night=()=>3,load('booking/pass.js').evening()==='票/3')",'电子票读取实时规则'],
    ["(load('booking/pass.js').evening=()=>'E',load('harbor/board.js').last=()=>'H',load('travel/notice.js').night()==='E;H')",'旅客提示组合真实渠道'],
    ["load('travel/notice.js').day()==='ok' && load('sail/cutoff.js').day()===4 && load('legacy/notice.js').night()==='泊位(18)+票/18'",'白班和旧版导出兼容']
  ]
}
// Transfer cases are defined before inference. Only goal and the isolated checkout reach the IDE.
function pairedFixture({goal,files:[rule,a,b,view],names:[base,left,right,entry],old,next,oldText,formats,first,separator}){
  const loadFn=(p,fn)=>'load('+JSON.stringify(p)+').'+fn
  const ref=(from,to)=>'./'+path.posix.relative(path.posix.dirname(from),to).replace(/\.js$/,'')
  const channel=(file,index,fn)=>'const source = require('+JSON.stringify(ref(file,rule))+')\nexports.normal = () => "standard"\nexports.'+fn+' = () => '+JSON.stringify(oldText[index])+'\n'
  const summary="const side = require("+JSON.stringify(ref(view,a))+")\nconst desk = require("+JSON.stringify(ref(view,b))+")\nexports.normal = () => side.normal()\nexports."+entry+" = () => "+JSON.stringify(oldText.join('~'))+"\n"
  const provider=loadFn(rule,base), funcs=[loadFn(a,left),loadFn(b,right)],output=loadFn(view,entry)
  const pretty=(i,n)=>formats[i].replace('{}',String(n)),expected=[first,1-first].map(i=>pretty(i,next)).join(separator)
  return {goal,files:{[rule]:'exports.normal = () => 1\nexports.'+base+' = () => '+old+'\n',
    [a]:channel(a,0,left),[b]:channel(b,1,right),[view]:summary,['legacy/'+path.posix.basename(view)]:summary,
    'misc/stamp.js':"exports.revision = () => 'stable'\n"},expected:[rule,a,b,view],
    checks:[[provider+'()==='+next+' && '+output+'()==='+JSON.stringify(expected),'共享值、格式和展示顺序'],
      ...funcs.map((fn,i)=>['('+provider+'=()=>'+(31+i)+','+fn+'()==='+JSON.stringify(pretty(i,31+i))+')','渠道独立读取共享值 '+i]),
      ['('+funcs[0]+'=()=>"A",'+funcs[1]+'=()=>"B",'+output+'()==='+JSON.stringify(first?'B'+separator+'A':'A'+separator+'B')+')','汇总按要求实时拼接'],
      [loadFn(view,'normal')+'()==="standard" && '+loadFn(rule,'normal')+'()===1','保留普通业务']]}
}
const librarySpec={
  goal:'预约取书的保留时长调整为 9 小时。馆员终端和借阅小票使用共享规则动态取值。借阅小票显示“PICK:<小时>”，馆员终端显示“留存(<小时>)”。取书摘要用竖线连接两个渠道，馆员终端在后、借阅小票在前。普通借阅及旧版导出保留原样。',
  files:['policy/hold.js','staff/terminal.js','print/receipt.js','pickup/note.js'],names:['reserved','reservedRow','pickupSlip','reservation'],
  old:4,next:9,oldText:['旧屏4','R4'],formats:['留存({})','PICK:{}'],first:1,separator:'|'
}
const library=pairedFixture(librarySpec)
const reassigned=pairedFixture({...librarySpec,
  goal:'预约取书的保留时长调整为 5 小时。馆员终端和借阅小票动态使用共享规则。借阅小票显示“留存(<小时>)”，馆员终端显示“PICK:<小时>”。取书摘要先列馆员终端再列借阅小票，用斜杠分隔。普通借阅及旧版导出保留原样。',
  next:5,formats:['PICK:{}','留存({})'],first:0,separator:'/'
})
const lift=pairedFixture({
  goal:'货运电梯巡检的间隔改为 15 分钟。机房面板和维护日志实时采用同一规则。机房面板显示“屏[<分钟>]”，维护日志显示“巡检/<分钟>”。值守页先列机房面板再列维护日志，用逗号分隔两个结果。客梯和历史导出原样保留。',
  files:['timers/service.js','reports/log.js','machine/panel.js','duty/overview.js'],names:['freight','freightRecord','serviceLine','inspection'],
  old:6,next:15,oldText:['巡检/6','屏[6]'],formats:['巡检/{}','屏[{}]'],first:1,separator:','
})
// Evaluate only the fixture's CommonJS modules inside a fresh, time-limited context per assertion.
function evaluate(files,expr){
  const modules=Object.entries(files).map(([p,body])=>JSON.stringify(p)+':(exports,require)=>{\n'+body+'\n}').join(',')
  const program='const modules={'+modules+'},cache={};function load(id){if(cache[id])return cache[id];const exports=cache[id]={}; modules[id](exports,s=>{const parts=id.split("/").slice(0,-1);for(const x of s.split("/")){if(x==="..")parts.pop();else if(x!==".")parts.push(x)}return load(parts.join("/")+".js")});return exports} ;'+expr
  return vm.runInNewContext(program,Object.create(null),{timeout:500,contextCodeGeneration:{strings:false,wasm:false}})
}
async function run(model,name,c){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'anvil-project-live-'))
  const root=path.join(dir,'project')
  const variant=process.env.PROJECT_VARIANT || 'original'
  if(variant==='reordered' && ['dispatch','museum','coldchain','ferry','library','lift','reassigned'].includes(name)){
    // These fixtures consist solely of independent requires and lazy function definitions.
    const files=Object.fromEntries(Object.entries(c.files).reverse().map(([file,body])=>{
      const lines=body.trimEnd().split('\n')
      return [file,[...lines.filter(s=>s.startsWith('const ')).reverse(),...lines.filter(s=>s.startsWith('exports.')).reverse()].join('\n')+'\n']
    }))
    c={...c,files}
  }
  const start=Date.now(),row={model,name,variant,passed:false}
  calls=[]
  try{
    for(const [p,body] of Object.entries(c.files)){await fs.mkdir(path.dirname(path.join(root,p)),{recursive:true});await fs.writeFile(path.join(root,p),body)}
    chosen=root;privateDir=path.join(dir,'private');registerChat(()=>null)
    await invoke('project:select')
    const snapshot=async()=>Object.fromEntries(await Promise.all(Object.keys(c.files).map(async p=>[p,await fs.readFile(path.join(root,p),'utf8')])))
    const plan=await invoke('project:send',model,c.goal,false)
    row.read=plan.read;row.order=plan.steps.map(s=>s.file);row.changed=[]
    assert.deepEqual(await snapshot(),c.files)
    let preview=plan.preview
    const applied=[]
    while(preview){
      row.changed.push(preview.relative)
      const result=await invoke('project:apply',preview.id)
      assert.equal(result.text,preview.replacement)
      await assert.rejects(invoke('project:apply',preview.id))
      applied.push(result.undoFile)
      preview=result.preview
    }
    const disk=await snapshot()
    const appliedPaths=(await fs.readdir(root,{recursive:true,withFileTypes:true})).filter(e=>e.isFile()).map(e=>path.relative(root,path.join(e.parentPath,e.name)).split(path.sep).join('/')).sort()
    assert.deepEqual(appliedPaths,Object.keys(c.files).sort())
    row.missing=c.expected.filter(p=>disk[p]===c.files[p]);row.extra=Object.keys(disk).filter(p=>!c.expected.includes(p)&&disk[p]!==c.files[p])
    row.failedChecks=c.checks.filter(([expr])=>{try{return evaluate(disk,expr)!==true}catch{return true}}).map(([,label])=>label)
    for(const p of c.expected){
      const preserved=c.files[p].split('\n').filter(line=>/^exports\.(day|local|home|domestic|normal|ambient)/.test(line))
      if(preserved.some(line=>!disk[p].split('\n').includes(line)))row.failedChecks.push('无关接口原文变化 '+p)
    }
    if(row.failedChecks.length || row.extra.length) row.diff=Object.fromEntries(row.changed.map(p=>[p,disk[p]]))
    for(const p of applied.reverse()) await invoke('project:undo',p)
    assert.deepEqual(await snapshot(),c.files)
    row.undo=true;row.passed=!row.missing.length&&!row.extra.length&&!row.failedChecks.length
  }catch(e){row.error=String(e)}
  finally{await fs.rm(dir,{recursive:true,force:true});row.seconds=+( (Date.now()-start)/1000 ).toFixed(2);row.calls=calls}
  console.log(JSON.stringify(row));return row.passed
}
;(async()=>{const tags=process.argv.slice(2);assert.ok(tags.length);for(const model of tags)for(const [name,c] of Object.entries({fee,shipping,dispatch,museum,coldchain,ferry,library,lift,reassigned})){
  if((process.env.PROJECT_CASES||'fee,shipping,dispatch,museum,coldchain,ferry,library,lift,reassigned').split(',').includes(name)&&!await run(model,name,c))process.exitCode=1
}})().catch(e=>{console.error(e);process.exitCode=1})
