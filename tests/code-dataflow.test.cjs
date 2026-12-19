require('tsx/cjs')
const test = require('node:test')
const assert = require('node:assert/strict')
const {compileFormat, firstNamedChannel, isFormattedFlow, matchChannelRoles, planFormattedFlow} = require('../src/main/code-dataflow.ts')

test('Formatting retains every selected runtime call and quotes literal text', () => {
  const expression = compileFormat('"{2}{1}\n', ['left.get()', 'right.get()'])
  assert.equal(expression, '"\\"" + right.get() + left.get() + "\\n"')
  assert.equal(compileFormat('{1}{2}', ['a.v()','b.v()']), '"" + a.v() + b.v()')
  assert.throws(()=>compileFormat('{1}', ['a.v()','b.v()']), /遗漏/)
  assert.throws(()=>compileFormat('{3}', ['a.v()','b.v()']), /未选择/)
})

test('One provider is updated once, CRLF and comments survive, and protected outputs are inaccessible', async () => {
  const read = new Map([
    ['settings.cjs','exports.base = () => 11; // only value\r\nexports.other = () => 1;\r\n'],
    ['left.cjs',"const u = require('./settings.cjs')\r\nexports.live = () => 'A11'; // retain\r\n"],
    ['right.cjs',"const v = require('./settings.cjs')\nexports.live = () => 'B11'\n"],
    ['panel.cjs',"const r = require('./right.cjs')\nconst l = require('./left.cjs')\nexports.summary = () => 'A11|B11'\n"],
    ['archive/panel.cjs',"const l = require('../left.cjs')\nconst r = require('../right.cjs')\nexports.summary = () => 'A11|B11'\n"]
  ])
  let leafCalls=0, leftSelections=0, rootSelections=0
  const ask=async(_,data,schema)=>{
    const key=Object.keys(schema.properties)[0]
    if(key==='entry'){
      assert.ok(!schema.properties.entry.enum.some(e=>e.startsWith('archive/')))
      return {entry:'panel.cjs#summary'}
    }
    if(key==='inputs'){
      if(data.current==='panel.cjs#summary'){
        if(++rootSelections===1) return {inputs:{r:'skip',l:'l.live()'}}
        assert.deepEqual(data.matchedPreviousCalls,['r.live()','l.live()'])
        assert.deepEqual(schema.properties.inputs.properties.r.enum,['r.live()'])
        return {inputs:{r:'r.live()',l:'l.live()'}}
      }
      if(data.current==='left.cjs#live'){
        if(++leftSelections===1) return {inputs:{u:'skip'}}
        assert.deepEqual(data.previousSelection,{u:'skip'})
        return {inputs:{u:'u.base()'}}
      }
      return {inputs:{v:'v.base()'}}
    }
    if(key==='assignment')return {assignment:'preserve_formats'}
    assert.equal(key,'value')
    assert.deepEqual(schema.properties.value.enum,[9,11])
    leafCalls++;return {value:9}
  }
  const plan=await planFormattedFlow('共享值改为 9，动态输出“A<值>”和“B<值>”，组合结果用竖线隔开。保留历史。','/project',read,ask)
  assert.equal(leafCalls,1)
  assert.equal(leftSelections,2)
  assert.equal(rootSelections,2)
  assert.equal(plan.edits.length,4)
  assert.equal(plan.edits[0].relative,'settings.cjs')
  assert.equal(plan.edits.at(-1).relative,'panel.cjs')
  assert.equal(plan.edits[0].after,'exports.base = () => 9; // only value\r\nexports.other = () => 1;\r\n')
  assert.equal(plan.edits.find(e=>e.relative==='left.cjs').after,"const u = require('./settings.cjs')\r\nexports.live = () => \"A\" + u.base(); // retain\r\n")
  assert.match(plan.edits.at(-1).after,/l\.live\(\).+r\.live\(\)/)
  for(const inputs of [{r:'r.live()',l:'skip'},{r:'other.live()',l:'l.live()'},{r:'r.live()',l:'l.live()',extra:'../../file'}]){
    await assert.rejects(planFormattedFlow('组合当前结果，保留历史','/project',read,async(_,d,s)=>
      s.properties.entry?{entry:'panel.cjs#summary'}:{inputs}))
  }
  for (const matches of [false,'true']) {
    let reviewed=false
    const declined=await planFormattedFlow('组合当前结果，保留历史','/project',read,async(_,data,schema)=>{
      if (schema.properties.entry) return {entry:'other'}
      assert.deepEqual(schema.properties.matches,{type:'boolean'})
      assert.equal(data.candidate.key,'panel.cjs#summary')
      reviewed=true
      return {matches}
    },true)
    assert.equal(reviewed,true)
    assert.equal(declined,undefined)
  }
  const review=async(_,data,schema)=>{
    if(schema.properties.entry) return {entry:'other'}
    if(schema.properties.vocabulary) return {vocabulary:{}}
    if(schema.properties.matches) return {matches:false}
    assert.equal(data.current,'panel.cjs#summary')
    throw new Error('verified entry')
  }
  await assert.rejects(planFormattedFlow('左端显示“A<值>”，右端显示“B<值>”。保留历史。','/project',read,review,true),/verified entry/)
  assert.equal(await planFormattedFlow('左端显示“A<值>”，右端显示“C<值>”。保留历史。','/project',read,review,true),undefined)
})

test('An explicit separator can identify composition without a composition keyword', () => {
  assert.equal(isFormattedFlow('两项使用共享规则，用逗号连接两项显示。'),true)
  assert.equal(isFormattedFlow('只调整文件列表，以逗号分隔。'),false)
})

test('Explicit role comparisons survive changes in mention order and decline ambiguous wording',()=>{
  const roles=['工位','手册']
  assert.equal(firstNamedChannel('手册在后、工位在前。',roles),roles[0])
  assert.equal(firstNamedChannel('先展示手册，再展示工位。',roles),roles[1])
  for(const goal of ['不要先列手册再列工位','先列工位再列手册。手册在前、工位在后。','合并工位和手册']){
    assert.equal(firstNamedChannel(goal,roles),undefined)
  }
})

test('Role vocabulary binds to distinct identifier words across permutations, with no vote from shared or conflicting words',()=>{
  const roles=['读取器','记录本'], modules=['render/readHead.js','render/eventLog.js']
  const vocabulary={'读取器':['read head','render'],'记录本':['log','render']}
  assert.equal(matchChannelRoles(roles,modules,vocabulary),'读取器')
  assert.equal(matchChannelRoles(roles,modules,vocabulary,true),'读取器')
  assert.equal(matchChannelRoles(roles,modules,{'读取器':['head'],'记录本':['unrelated']},true),undefined)
  assert.equal(matchChannelRoles([...roles].reverse(),[...modules].reverse(),vocabulary),'记录本')
  assert.equal(matchChannelRoles(roles,modules,{'读取器':['render'],'记录本':['render']}),undefined)
  assert.equal(matchChannelRoles(roles,modules,{'读取器':['head','event'],'记录本':['log']}),undefined)
  assert.equal(matchChannelRoles(roles,modules,{'读取器':'read','记录本':['log']}),undefined)
})

test('Rejected entry is reconsidered only with two independent matching imports; rejection remains valid',async()=>{
  const sources=new Map([
    ['x.js',"exports.code = () => 'One'"],['y.js',"exports.code = () => 'Two'"],
    ['page.js',"const y = require('./y')\nconst x = require('./x')\nexports.active = () => 'One/Two'\nexports.other = () => 'One only'"]
  ])
  let calls=0
  const run=()=>planFormattedFlow('汇总当前结果','/test',sources,async(_,data,schema)=>{
    calls++
    if(data.candidates){
      assert.deepEqual(schema.properties.entry.enum,['page.js#active','other'])
      assert.deepEqual(data.candidates[0].outputs.map(c=>c.old),['Two','One'])
    }
    return {entry:'other'}
  })
  assert.equal(await run(),undefined)
  assert.equal(calls,2)
  sources.set('y.js',"exports.code = () => 'Neither'")
  calls=0
  assert.equal(await run(),undefined)
  assert.equal(calls,1)
})
