import path from 'node:path'
import type { ProjectEdit } from './code-project'

type Scalar = string | number
interface Binding { alias: string; file: string }
interface SymbolInfo { name: string; start: number; end: number; value: Scalar }
interface ModuleInfo { file: string; imports: Binding[]; symbols: SymbolInfo[] }
interface Target { module: ModuleInfo; symbol: SymbolInfo }
type Ask = (prompt: string, data: unknown, schema: object, maxTokens?: number) => Promise<Record<string, unknown>>
const field = (key: string, schema: object) => ({
  type: 'object', properties: { [key]: schema }, required: [key], additionalProperties: false
})
const choice = (values: string[]) => ({type: 'string', enum: values})
const id = (t: Target) => t.module.file + '#' + t.symbol.name

// Preserve all bytes outside the literal, including indentation, comments, and original line endings.
// Only accept unambiguous, zero-argument CommonJS arrow exports with simple literal bodies.
function parseModule(file: string, source: string, files: Set<string>): ModuleInfo | undefined {
  const imports: Binding[] = [], symbols: SymbolInfo[] = []
  const exportsSeen = new Set<string>()
  for (const line of source.matchAll(/[^\r\n]+/g)) {
    const text = line[0].trim()
    if (!text || text.startsWith('//') || /^['"]use strict['"];?$/.test(text)) continue
    const imported = /^const\s+([\w$]+)\s*=\s*require\(\s*(['"])(\.[^'"]+)\2\s*\)\s*;?$/.exec(text)
    if (imported) {
      const base = path.posix.join(path.posix.dirname(file), imported[3])
      const to = [base,base+'.js',base+'/index.js'].find(p=>files.has(p))
      if (!to || imports.some(b=>b.alias===imported[1])) return
      imports.push({alias:imported[1],file:to})
      continue
    }
    const def = /^\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=\s*\(\s*\)\s*=>\s*/.exec(line[0])
    if (!def || exportsSeen.has(def[1])) return
    exportsSeen.add(def[1])
    const literal = /^(-?(?:0|[1-9]\d*)(?:\.\d+)?|'[^'\\]*'|"[^"\\]*")\s*;?\s*(?:\/\/.*)?$/.exec(line[0].slice(def[0].length))
    if (!literal) continue
    const raw = literal[1], start = line.index! + def[0].length
    const value = /^['"]/.test(raw) ? raw.slice(1,-1) : Number(raw)
    if (typeof value === 'number' && !Number.isFinite(value)) return
    symbols.push({name:def[1],start,end:start+raw.length,value})
  }
  return {file,imports,symbols}
}

// Infer a format option only when previous provider values identify unique, non-overlapping substrings.
function oldFormat(value: string, previous: Scalar[]): string | undefined {
  const matches = previous.map((v,i)=>{
    const part=String(v), start=value.indexOf(part)
    return part && start>=0 && start===value.lastIndexOf(part) ? {i,start,end:start+part.length} : undefined
  })
  if(matches.some(m=>!m)) return
  const ordered=matches.flatMap(m=>m?[m]:[]).sort((a,b)=>a.start-b.start)
  let pos=0, result=''
  for(const m of ordered){
    if(m.start<pos) return
    result+=value.slice(pos,m.start)+'{'+(m.i+1)+'}'
    pos=m.end
  }
  return result+value.slice(pos)
}

export function compileFormat(format: string, calls: string[]) {
  if(format.length>512) throw new Error('输出格式过长')
  const used=new Set<number>(), chunks:string[]=[]
  let pos=0
  for(const m of format.matchAll(/\{(\d+)\}/g)){
    const i=Number(m[1])-1
    if(!calls[i]) throw new Error('格式引用了未选择的输入')
    if(m.index!>pos) chunks.push(JSON.stringify(format.slice(pos,m.index)))
    // Start in string context even if the first two calls both return numbers.
    if(!chunks.length) chunks.push('""')
    chunks.push(calls[i])
    used.add(i)
    pos=m.index!+m[0].length
  }
  if(used.size!==calls.length) throw new Error('格式遗漏了动态输入，必须使用全部占位符')
  if(pos<format.length) chunks.push(JSON.stringify(format.slice(pos)))
  return chunks.join(' + ')
}

export function isFormattedFlow(goal: string) {
  return (!!joinSeparator(goal) || /组合|拼接|汇总|合并|总览|combine|compose|aggregat|concatenat/i.test(goal)) &&
    /动态|当前|实时|统一|共用|共享|同一|live|shared|current|dynamic/i.test(goal)
}

function requestedLayouts(goal: string) {
  const layouts = new Set<string>()
  const masked = goal.replace(/[“「`"]([^”」`"\r\n]{1,160})[”」`"]/g, (match, sample: string) => {
    if (!/<[^<>\r\n]{1,40}>/.test(sample)) return match
    if ((sample.match(/</g) ?? []).length === 1) layouts.add(sample.replace(/<[^<>]+>/, '{1}'))
    return ' '
  })
  for (const m of masked.matchAll(/[A-Za-z0-9_:/()[\]-]*<[^<>\r\n]{1,40}>[A-Za-z0-9_:/()[\]-]*/g)) {
    const template = m[0].replace(/<[^<>]+>/, '{1}')
    if (template !== '{1}') layouts.add(template)
  }
  return layouts
}

// Bind templates to the business names in the user's clauses before mapping them to code.
function namedFormats(goal:string, layouts:string[]) {
  const clauses=goal.replace(/<[^<>\r\n]{1,40}>/g,'{1}').split(/[，,。；;\n]/)
  const roles=new Map<string,string>()
  for(const clause of clauses){
    const match=/^\s*([\p{L}\p{N}_ -]{1,24}?)\s*(?:显示为?|展示为?|输出为?)\s*[“「"\x60]([^”」"\x60]+)[”」"\x60]\s*$/u.exec(clause)
    if(!match) continue
    const name=match[1].trim(), format=match[2]
    if(!layouts.includes(format) || roles.has(name) || [...roles.values()].includes(format)) return
    roles.set(name,format)
  }
  return roles.size===2?roles:undefined
}

// Recognize affirmative comparisons of two named roles. Leave other wording to the model.
export function firstNamedChannel(goal:string, names:string[]) {
  if(names.length!==2 || names.some(n=>!n) || names[0].includes(names[1]) || names[1].includes(names[0])) return
  const found=new Set<string>()
  for(const sentence of goal.split(/[。！？；;\n]/)){
    if(!names.every(n=>sentence.includes(n))) continue
    if(/不要|不能|不得|不再|不应|并非|不是|不在|取消|避免|改成|而非|除非|如果|或者/.test(sentence)) continue
    const escaped=names.map(n=>n.replace(/[.*+?^$}{()|[\]\\]/g,'\\$&'))
    for(const i of [0,1]){
      const a=escaped[i], b=escaped[1-i],gap='\\s*[、，,]?\\s*'
      const patterns=['先(?:列出?|显示|展示|输出|放)?\\s*'+a+gap+'再(?:列出?|显示|展示|输出|放)?\\s*'+b,
        a+'\\s*在前'+gap+b+'\\s*在后', b+'\\s*在后'+gap+a+'\\s*在前']
      if(patterns.some(p=>new RegExp(p,'u').test(sentence))) found.add(names[i])
    }
  }
  return found.size===1?[...found][0]:undefined
}

// Match independently translated role vocabulary to actual code identifiers. Shared
// tokens (e.g. "channel") provide no evidence for either assignment.
export function matchChannelRoles(names:string[], identifiers:string[], vocabulary:unknown, requireBoth=false) {
  if(!vocabulary || typeof vocabulary!=='object' || Array.isArray(vocabulary) || names.length!==2 || identifiers.length!==2) return
  const words=(s:string)=>new Set(s.replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase().match(/[a-z]{2,}/g) ?? [])
  const code=identifiers.map(words)
  const terms=names.map(name=>{
    const terms=(vocabulary as Record<string,unknown>)[name]
    if(!Array.isArray(terms) || terms.length>10 || !terms.every(t=>typeof t==='string' && t.length<=64)) return
    return words(terms.join(' '))
  })
  if(!terms[0]?.size || !terms[1]?.size) return
  const votes=terms.map((list,i)=>code.map((tokens,j)=>
    [...list!].some(word=>tokens.has(word) && !code[1-j].has(word) && !terms[1-i]!.has(word))))
  const straight=votes[0][0] || votes[1][1], crossed=votes[0][1] || votes[1][0]
  if(straight===crossed) return
  if(requireBoth && !(straight ? votes[0][0] && votes[1][1] : votes[0][1] && votes[1][0])) return
  return straight?names[0]:names[1]
}

function joinSeparator(goal: string) {
  const match=/(?:用|以)\s*(竖线|竖杠|斜杠|逗号|分号|空格)?\s*([|/／｜,，;；·→])?\s*(?:隔开|分隔|拼接|连接)/.exec(goal)
  const named:Record<string,string>={竖线:'|',竖杠:'|',斜杠:'/',逗号:',',分号:';',空格:' '}
  return match && (match[2] || named[match[1]])
}

function explicitNumericTarget(goal:string) {
  const numbers=goal.match(/[-+]?\d+(?:\.\d+)?/g)
  if(numbers?.length!==1) return
  const target=/(?:改为|改到|改成|调为|调至|调整到|调整为|缩短至|设为|设置为|set to)\s*([-+]?\d+(?:\.\d+)?)\s*(?:小时|分钟|秒|天|度|次|个|%|℃|hours?|minutes?|seconds?)?\s*(?=[。；，,;.!?]|$)/i.exec(goal)
  if(target && target[1]===numbers[0] && Number.isFinite(Number(target[1]))) return Number(target[1])
}

export function isPreservedHistory(goal:string,file:string) {
  const requested=/(?:历史|旧版|老版|historical|legacy)[^。；;\n]{0,24}(?:兼容|保留|原样|不变|不动|unchanged)|(?:保留|保持|不改|别动|preserve|keep)[^。；;\n]{0,24}(?:历史|旧版|老版|legacy|historical)/i.test(goal)
  return requested && /(?:^|[/_.-])(?:legacy|historical|history|archive|旧版|历史)(?:[/_.-]|$)/i.test(file)
}

export async function planFormattedFlow(goal:string, root:string, sources:Map<string,string>, ask:Ask, confirmSingleEntry = false) {
  const names=new Set(sources.keys()), modules=new Map<string,ModuleInfo>()
  for(const [file,body] of sources){
    if(!/\.(?:cjs|js)$/i.test(file)) continue
    const info=parseModule(file,body,names)
    if(info) modules.set(file,info)
  }
  const protectedFile=(file:string)=>isPreservedHistory(goal,file)
  const entries=new Map<string,Target>()
  for(const module of modules.values()){
    if(protectedFile(module.file) || module.imports.length<2 || module.imports.some(b=>!modules.get(b.file)?.symbols.length)) continue
    for(const symbol of module.symbols){
      const target={module,symbol}
      if(typeof symbol.value==='string') entries.set(id(target),target)
    }
  }
  if(!entries.size) return
  const writtenLayouts=[...requestedLayouts(goal)]
  const goalRoles=writtenLayouts.length===2?namedFormats(goal,writtenLayouts):undefined
  let glossary: Record<string,unknown> | undefined
  async function vocabulary(names:string[]) {
    const wordList={type:'array',items:{type:'string',...(confirmSingleEntry && {pattern:'^[a-z]+$'})},minItems:confirmSingleEntry?5:2,maxItems:8}
    const translationPrompt=confirmSingleEntry
      ? 'Translate each channel label into at least five distinct lowercase English keywords. Include common short software names for the physical object, its document or interface, its operator, and synonyms. Use single words. Keep the given channel labels as JSON keys.'
      : '把每个业务渠道名分别译成软件源码常用的英文单词。每项列出 3 至 6 个准确的英文同义词或组成词，包含设备、媒介或场所名称。不要猜文件名，避免两个角色通用的词。'
    glossary ??= await ask(translationPrompt,
      {roles:names},field('vocabulary',{type:'object',properties:Object.fromEntries(names.map(n=>[n,wordList])),required:names,additionalProperties:false}),240)
    return glossary.vocabulary
  }
  const recoveredRoles=new Map<string,string>()
  let entry=await ask('选择用户要改变的最终输出函数。从它沿现有导入向上读取依赖。当前函数返回常量，若任务不能用规则值与动态文本格式实现，选 other',
    {goal,outputs:[...entries].map(([key,t])=>({key,old:t.symbol.value,imports:t.module.imports}))},
    field('entry',choice([...entries.keys(),'other'])),120)
  if(entry.entry==='other'){
    const corroborated=[...entries].flatMap(([key,{module,symbol}])=>{
      const outputs=module.imports.flatMap(b=>{
        if(protectedFile(b.file)) return []
        const matches=modules.get(b.file)?.symbols.filter(s=>typeof s.value==='string' && s.value.length && String(symbol.value).includes(s.value))
        return matches?.length===1?[{file:b.file,call:b.alias+'.'+matches[0].name,old:matches[0].value}]:[]
      })
      if(new Set(outputs.map(o=>o.file)).size<2 || !oldFormat(String(symbol.value),outputs.map(o=>o.old))) return []
      return [{key,previous:symbol.value,outputs}]
    })
    if(!corroborated.length) return
    if (confirmSingleEntry && corroborated.length===1) {
      const candidate=corroborated[0]
      const roles=goalRoles && [...goalRoles.keys()].sort()
      const [left,right]=candidate.outputs.map(output=>modules.get(output.file))
      const shared=left?.imports.filter(a=>right?.imports.some(b=>a.file===b.file) && !protectedFile(a.file)) ?? []
      // An old common literal surrounded by both requested formats is evidence even
      // when a model translates the channel names differently from the source.
      const formatsMatch=roles && candidate.outputs.length===2 && shared.some(b=>
        modules.get(b.file)?.symbols.some(s=>{
          const rendered=writtenLayouts.map(layout=>layout.replace('{1}',()=>String(s.value)))
          return new Set(rendered).size===2 && new Set(candidate.outputs.map(o=>o.old)).size===2 &&
            writtenLayouts.every(layout=>/\p{L}/u.test(layout.replace('{1}',''))) &&
            candidate.outputs.every(o=>typeof o.old==='string' && rendered.includes(o.old))
        }))
      // Require independent matches for BOTH requested roles before trusting the unique reverse caller.
      const grounded=formatsMatch || (roles && candidate.outputs.length===2 && shared.length>0 &&
        matchChannelRoles(roles,candidate.outputs.map(o=>o.file+' '+o.call),await vocabulary(roles),true))
      // Before falling back to file edits, test whether both branches expose the same old rule.
      // A model still has to identify which business channel belongs to the actual import.
      if (!grounded && roles && candidate.outputs.length===2 && explicitNumericTarget(goal)!==undefined &&
          joinSeparator(goal) && firstNamedChannel(goal,roles) &&
          shared.some(b=>modules.get(b.file)?.symbols.filter(s=>typeof s.value==='number' &&
            candidate.outputs.every(o=>typeof o.old==='string' && !!oldFormat(o.old,[s.value]))).length===1)) {
        const pair=[...candidate.outputs].sort((a,b)=>a.file.localeCompare(b.file,'en'))
        const identified=await ask('Match the two real source channels to the user’s business labels. Choose the role of the FIRST source module from the given labels, using its filename and exported function. The second source must have the remaining role. Choose uncertain if this pair is unrelated to the requested summary.',
          {request:goal,roles,first:pair[0],second:pair[1]},field('role',choice([...roles,'uncertain'])),48)
        if (typeof identified.role==='string' && roles.includes(identified.role)) {
          recoveredRoles.set(pair[0].file,identified.role)
          recoveredRoles.set(pair[1].file,roles.find(role=>role!==identified.role)!)
        }
      }
      if (!grounded && !recoveredRoles.size) {
        const verdict=await ask('判断这个函数是否负责用户要调整的汇总显示。previous 是修改前的文本，outputs 是源码中能重现它的各个来源。根据用途和依赖判断，即使旧数值、格式、顺序与新需求不同也可匹配。证据不足时返回 false。',
          {goal,candidate},field('matches',{type:'boolean'}),24)
        if (verdict.matches!==true) return
      }
      entry={entry:candidate.key}
    } else {
      entry=await ask('复核入口。下列函数的旧输出逐项包含不同导入模块的实际显示值。哪项负责需求描述的组合输出？如果这些组合都与任务无关，仍可选 other。',
        {goal,candidates:corroborated},field('entry',choice([...corroborated.map(c=>c.key),'other'])),120)
    }
    if(entry.entry==='other') return
    if(!corroborated.some(c=>c.key===entry.entry)) throw new Error('复核入口与依赖证据不匹配')
  }
  const first=entries.get(String(entry.entry))
  if(!first) throw new Error('所选入口不在项目清单')
  const entryKey=id(first)
  const examples=new Map<string,Scalar>()
  const branchLayouts=new Map<string,string>()
  const done=new Set<string>(), active=new Set<string>()
  const selected:{target:Target; expression:string; instruction:string}[]=[]
  async function visit(t:Target) {
    const key=id(t)
    if(done.has(key)) return
    if(active.has(key) || done.size+active.size>=10) throw new Error('所选依赖有环或超出本轮范围')
    active.add(key)
    const options=new Map<string,Target>()
    for(const b of t.module.imports){
      const provider=modules.get(b.file)
      if(!provider || protectedFile(b.file)) continue
      for(const symbol of provider.symbols) options.set(b.alias+'.'+symbol.name+'()', {module:provider,symbol})
    }
    let expression:string, instruction:string
    if(!t.module.imports.length){
      const type=typeof t.symbol.value
      const numericTarget=type==='number'?explicitNumericTarget(goal):undefined
      const allowedValues=numericTarget===undefined?undefined:[...new Set([numericTarget,t.symbol.value])]
      const answer=await ask('你正在修改业务规则的定义。按用户的业务目标填写新的基础值，保留原类型。其他函数不在本步修改范围',
        {goal,definition:key,previous:t.symbol.value},field('value',allowedValues?{type,enum:allowedValues}:{type}),120)
      if(typeof answer.value!==type || (type==='number'&&!Number.isFinite(answer.value)) ||
          (allowedValues && !allowedValues.includes(answer.value as Scalar)) ||
          (typeof answer.value==='string'&&answer.value.length>512)) throw new Error('模型返回了无效的规则值')
      expression=answer.value===t.symbol.value
        ? sources.get(t.module.file)!.slice(t.symbol.start,t.symbol.end)
        : JSON.stringify(answer.value)
      examples.set(key,answer.value as Scalar)
      instruction='更新 '+t.symbol.name+' 的规则值'
    }else{
      if(typeof t.symbol.value!=='string' || !options.size) throw new Error('所选消费者需要文本输出及可定位的上游函数')
      const previous=t.symbol.value
      const fields:Record<string,object>=Object.create(null)
      const branches=t.module.imports.map(b=>{
        const candidates=[...options].filter(([call])=>call.startsWith(b.alias+'.')).map(([call,p])=>({
          call, previous:p.symbol.value, appearsInCurrent:previous.includes(String(p.symbol.value))
        })).sort((a,b)=>Number(b.appearsInCurrent)-Number(a.appearsInCurrent))
        fields[b.alias]=choice([...candidates.map(c=>c.call),'skip'])
        return {alias:b.alias,file:b.file,candidates}
      })
      const schema=field('inputs',{type:'object',properties:fields,required:Object.keys(fields),additionalProperties:false})
      const evidence={goal,current:key,previous,branches}
      let inputs=await ask('沿每条直接导入选择给当前函数提供值的上游。逐个别名只选一个函数或 skip，比较当前业务、现有显示样例和上游值，保留不变的业务不要选',evidence,schema,220)
      const minimum=key===entryKey?2:1
      if(inputs.inputs && typeof inputs.inputs==='object' && Object.values(inputs.inputs).filter(value=>value!=='skip').length<minimum){
        // For a two-input summary, skipping an import cannot meet the contract
        // when both old values can be traced to distinct, non-overlapping spans.
        const matches=branches.map(b=>b.candidates.filter(c=>c.appearsInCurrent))
        const confirmed=minimum===2 && branches.length===2 && branches[0].file!==branches[1].file
          && matches.every(m=>m.length===1) && oldFormat(previous,matches.map(m=>m[0].previous))
        const retrySchema=confirmed?field('inputs',{type:'object',
          properties:Object.fromEntries(branches.map(b=>[b.alias,choice(b.candidates.map(c=>c.call))])),
          required:Object.keys(fields),additionalProperties:false}):schema
        inputs=await ask('上次的选择无法实现用户要求的动态输出。比较当前输出包含的旧值与候选函数的 previous，检查具体哪个函数提供了它。'+(confirmed?'两个渠道都有独立的旧值证据，各选择一个真实函数。':'重新逐项选择真实依赖，若源码确实没有合适的函数仍可选 skip。'),
          {...evidence,previousSelection:inputs.inputs,minimumInputs:minimum,...(confirmed && {matchedPreviousCalls:matches.map(m=>m[0].call)})},retrySchema,220)
      }
      if(!inputs.inputs || typeof inputs.inputs!=='object' || Array.isArray(inputs.inputs)) throw new Error('上游选择格式无效')
      const picked=inputs.inputs as Record<string,unknown>, calls:string[]=[]
      if(Object.keys(picked).length!==branches.length || branches.some(b=>!Object.hasOwn(picked,b.alias))) throw new Error('每条导入分支都需要一个明确的选择')
      for(const b of branches){
        const call=picked[b.alias]
        if(call==='skip') continue
        if(typeof call!=='string' || !b.candidates.some(c=>c.call===call)) throw new Error('模型选择的调用关系无效')
        calls.push(call)
      }
      if(!calls.length) throw new Error('当前输出没有选择任何动态输入')
      if(key===entryKey && new Set(calls.map(c=>options.get(c)!.module.file)).size<2) throw new Error('汇总输出只选择了一条依赖分支')
      const providers=calls.map(c=>options.get(c)!)
      let namedFirst:string|undefined
      if(key===entryKey && providers.length===2){
        const written=writtenLayouts
        const roles=goalRoles
        const matching=providers.map(p=>written.filter(format=>{
          const [prefix,suffix]=format.split('{1}')
          const value=p.symbol.value
          return typeof value==='string' && value.startsWith(prefix) && value.endsWith(suffix) && value.length>prefix.length+suffix.length
        }))
        if(roles && providers.every(p=>p.module.imports.length && typeof p.symbol.value==='string')){
          // A stable identity makes template ownership independent of display and import order.
          const channels=providers.map((p,i)=>({call:calls[i],module:p.module.file,export:p.symbol.name,old:p.symbol.value}))
            .sort((a,b)=>a.module<b.module?-1:a.module>b.module?1:0)
          const names=[...roles.keys()].sort()
          const confirmedRole=channels.every(c=>recoveredRoles.has(c.module))
            ? recoveredRoles.get(channels[0].module) : undefined
          const matched=confirmedRole ??
            matchChannelRoles(names,channels.map(c=>c.module+' '+c.call),await vocabulary(names))
          const role=matched ?? (await ask('给第一个源码模块标注业务身份。根据它的目录、调用名、旧输出和另一个模块判断。role 选该模块对应的中文渠道名称。两个模块各对应一个角色。',
            {moduleToIdentify:channels[0],otherModule:channels[1],roles:names},field('role',choice([...names,'uncertain'])),96)).role
          if(role!=='uncertain'){
            if(typeof role!=='string') throw new Error('渠道身份无效')
            if(!roles.has(role)) throw new Error('渠道身份不属于当前需求')
            const channelNames=[role,names.find(n=>n!==role)!]
            const firstName=firstNamedChannel(goal,names)
            channels.forEach((c,i)=>{
              branchLayouts.set(id(options.get(c.call)!),roles.get(channelNames[i])!)
              if(firstName===channelNames[i]) namedFirst=c.call
            })
          }
        }
        if(!branchLayouts.size && written.length===2 && matching.every(list=>list.length===1) && matching[0][0]!==matching[1][0]){
          const currentFormats=matching.map(list=>list[0])
          const channels=providers.map((p,i)=>({function:id(p),current:p.symbol.value,existingFormat:currentFormats[i]}))
          const decision=await ask('这两个渠道各有一种现有样式，两种样式也都在用户原文中。判断用户是保留各渠道的样式改为动态取值，还是明确要求把两种样式调换。总览的显示次序单独处理',
            {goal,channels},field('assignment',choice(['preserve_formats','exchange_formats'])),64)
          if(decision.assignment!=='preserve_formats' && decision.assignment!=='exchange_formats') throw new Error('渠道样式分配无效')
          providers.forEach((p,i)=>branchLayouts.set(id(p),currentFormats[decision.assignment==='preserve_formats'?i:1-i]))
        } else if(!branchLayouts.size && written.length===2 && providers.every(p=>p.module.imports.length && typeof p.symbol.value==='string')){
          const clauses=goal.replace(/<[^<>\r\n]{1,40}>/g,'{1}').split(/[，,。；;\n]/)
          const template=written[0]
          const owner=await ask('这项格式要求属于源码中的哪个渠道？阅读含该模板的原句，按渠道的职责、模块名及旧显示选择它的真实函数。另一种模板归另一个渠道。此步不涉及最终显示顺序',
            {template,requirement:clauses.find(clause=>clause.includes(template)),goal,
              channels:providers.map((p,i)=>({call:calls[i],definition:id(p),previous:p.symbol.value}))},
            field('channel',choice(calls)),96)
          const index=calls.indexOf(String(owner.channel))
          if(index<0) throw new Error('渠道样式分配无效')
          branchLayouts.set(id(providers[index]),written[0])
          branchLayouts.set(id(providers[1-index]),written[1])
        }
      }
      for(const p of providers) await visit(p)
      const suggested=oldFormat(t.symbol.value,providers.map(p=>p.symbol.value))
      const slots=calls.map((call,i)=>({token:'{'+(i+1)+'}',call,newValue:examples.get(id(providers[i]))!}))
      const render=(layout:string)=>layout.replace(/\{(\d+)\}/g,(_,n)=>String(slots[Number(n)-1]?.newValue))
      const formats=new Set<string>()
      if(suggested) formats.add(suggested)
      let explicit=false
      if(slots.length===1 && suggested){
        const written=requestedLayouts(goal)
        if(written.has(suggested) && written.size>1){
          for(const layout of written) formats.add(layout)
          explicit=true
        }
      } else if(slots.length>1){
        const separator=joinSeparator(goal)
        const separators=separator ? [separator] : [...new Set(goal.match(/[|/／｜;；·→]/g) ?? [])]
        if(separator && slots.length===2 && key===entryKey){
          formats.clear()
          explicit=true
        }
        for(const sep of separators){
          const tokens=slots.map(s=>s.token)
          formats.add(tokens.join(sep))
          formats.add(tokens.reverse().join(sep))
        }
      }
      const role=key===entryKey?'最终组合输出，上游已经完成各自的格式化':'独立渠道，只返回当前渠道的输出，另一个渠道和总览另行生成'
      let layout:unknown=branchLayouts.get(key)
      const join=joinSeparator(goal)
      if(key===entryKey && join && slots.length===2){
        const alternatives=slots.map((slot,i)=>{
          const other=slots[1-i], template=slot.token+join+other.token
          return {first:slot.call,then:other.call,template,display:render(template)}
        })
        // When the existing join already satisfies the request, a value change alone
        // should not reorder its operands. Ambiguous old literals still require a choice.
        const prior=alternatives.find(a=>a.template===suggested)
        const orderRequested=/顺序|次序|调换|互换|倒序|逆序|在前|在后|开头|开首|结尾|先.{0,36}(?:再|后)|从.{1,24}到|before|after|first|last|order|reverse/i.test(goal)
        if(namedFirst){
          layout=alternatives.find(a=>a.first===namedFirst)!.template
        }else if(prior && !orderRequested){
          layout=prior.template
        }else{
          const ordering=goal.split(/[。；;\n]/).filter(sentence=>/顺序|次序|在前|在后|先|first|before|after/i.test(sentence))
          const definitions=goal.replace(/<[^<>\r\n]{1,40}>/g,'{1}').split(/[，,。；;\n]/)
          const choices=alternatives.map(({first,display},i)=>{
            const format=branchLayouts.get(id(providers[i]))
            return {first,display,firstChannelRequirement:format && definitions.find(part=>part.includes(format))}
          })
          const answer=await ask('阅读用户的排列要求，找出要先显示的渠道。choices 中 firstChannelRequirement 是每个备选首项对应的业务原句。返回应该排第一的真实函数名。用户没有提出顺序时沿用旧次序',
            {ordering:ordering.length?ordering:[goal],current:key,oldOutput:previous,previousFirst:prior?.first,choices},
            field('first',choice(calls)),96)
          const selectedOrder=alternatives.find(a=>a.first===answer.first)
          if(!selectedOrder) throw new Error('需要选择已读取的渠道顺序')
          layout=selectedOrder.template
        }
      }
      if(formats.size && layout===undefined){
        const layouts=[...formats]
        const selection=await ask('按当前函数职责选择一个候选显示效果。对照该函数原有显示，保留用户仍然要求的部分。检查新样例中的单位、次序和分隔符。'+(explicit?'候选来自用户给出的格式。':'都不符合才选 custom。'),
          {goal,current:key,role,oldOutput:t.symbol.value,slots,layouts:layouts.map(template=>({template,example:render(template)}))},
          field('layout',choice(explicit ? layouts : [...layouts,'custom'])),120)
        if(explicit && !layouts.includes(String(selection.layout))) throw new Error('输出格式不在用户给定的范围')
        if(selection.layout!=='custom' && layouts.includes(String(selection.layout))) layout=selection.layout
      }
      let feedback=''
      expression=''
      for(let attempt=0;attempt<2;attempt++){
        if(typeof layout!=='string') layout=(await ask('用占位符写当前函数的新显示格式。每个上游值必须用对应的 {1}、{2} 等表示。只填此函数负责的文字和分隔符，严格按用户要求的次序',
          {goal,current:key,role,slots,previous:t.symbol.value,previousFormat:suggested,feedback},
          field('format',{type:'string',maxLength:512}),200)).format
        if(typeof layout==='string'){
          try {
            expression=compileFormat(layout,calls)
            examples.set(key,render(layout))
            break
          } catch(e){feedback=String(e);layout=undefined}
        }
      }
      if(!expression) throw new Error('模型没有给出覆盖所选分支的动态格式')
      instruction=t.symbol.name+' 按格式调用 '+calls.join('、')
    }
    selected.push({target:t,expression,instruction})
    active.delete(key)
    done.add(key)
  }
  await visit(first)
  const byFile=new Map<string,typeof selected>()
  for(const patch of selected){
    const file=patch.target.module.file
    byFile.set(file,[...(byFile.get(file)??[]),patch])
  }
  const edits:ProjectEdit[]=[], steps:{file:string;instruction:string}[]=[]
  for(const [file,patches] of byFile){
    const instruction=patches.map(p=>p.instruction).join('；')
    const before=sources.get(file)!
    let after=before
    for(const p of [...patches].sort((a,b)=>b.target.symbol.start-a.target.symbol.start)){
      const {start,end}=p.target.symbol
      after=after.slice(0,start)+p.expression+after.slice(end)
    }
    steps.push({file,instruction})
    if(before!==after) edits.push({file:path.join(root,file),relative:file,instruction,before,after})
  }
  return {read:[...sources.keys()],versions:sources,steps,edits}
}
