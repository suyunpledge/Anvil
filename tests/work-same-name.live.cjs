const {createRequire}=require('node:module'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict')
const within=createRequire(path.join(path.resolve(__dirname,'..'),'package.json'));within('tsx/cjs')
const {planWork}=within('./src/main/work-planner.ts')
const {WorkFiles,previewChoices,sourcePath}=within('./src/main/work-files.ts')
const model=process.argv[2],file='明细.csv',a='收据/已核准/'+file,b='收据/待审核/'+file,c='参考/'+file,t='待入账'
const cases=[
  ['left','把「'+a+'」放入「'+t+'」。',[a]],
  ['right','将「'+b+'」移到「'+t+'」。',[b]],
  ['ambiguous','把「明细.csv」放入「待入账」。',[]],
  ['pair-rename','把「'+a+'」和「'+b+'」放入「'+t+'」。',[a,b],'rename'],
  ['pair-skip','把「'+a+'」和「'+b+'」放入「'+t+'」。',[a,b],'skip'],
  ['semantic-approved','只把收据中审批通过的那份明细放入「待入账」，其他留在原位。',[a]],
  ['semantic-pending','请仅将收据中还没有审核的明细归入「待入账」，不要碰已审核通过的收据和参考资料。',[b]],
  ['semantic-select','只把用于参考的那一份明细移至「待入账」，其余文件保持原位。',[c]]
]
assert.ok(model,'请提供本地模型标签')
const original=global.fetch;let calls=0
global.fetch=(url,opts)=>{if(String(url).endsWith('/chat'))calls++;return original(url,opts)}
async function tree(root){
 const out={}
 for(const p of await fs.readdir(root,{recursive:true,withFileTypes:true})){
   const fp=path.join(p.parentPath,p.name),rel=path.relative(root,fp).replaceAll('\\','/')
   out[rel]=p.isDirectory()?null:await fs.readFile(fp,'utf8')
 }
 return out
}
async function run([name,goal,want,policy]){
 const temp=await fs.realpath(os.tmpdir())
 const area=await fs.mkdtemp(path.join(temp,'anvil-name-check-')),root=path.join(area,'tree')
 const r={model,name,pass:false};calls=0
 try{
  for(const x of [a,b,c,t+'/'+file,t+'/明细 (1).csv']){
    await fs.mkdir(path.dirname(path.join(root,x)),{recursive:true})
    await fs.writeFile(path.join(root,x),'source:'+x)
  }
  const disk=await tree(root),host=new WorkFiles(path.join(area,'undo')),inv=await host.inventory(root)
  const result=await planWork(model,goal,inv,AbortSignal.timeout(80000))
  const got=r.selected=result.moves.map(m=>sourcePath(m.file))
  assert.deepEqual(got.sort(),[...want].sort())
  assert.ok(result.moves.every(m=>m.folder===t))
  if(name.startsWith('semantic-'))assert.ok(calls>0)
  if(!want.length)assert.match(result.answer,/同名|相对路径/)
  else{
    const p=await host.review(inv,result.moves)
    assert.ok(p.rows.every(row=>row.conflict&&row.choice==='skip'))
    const preview=await host.review(inv,result.moves,previewChoices(p.rows,'conflicts',policy??'rename'))
    assert.deepEqual(await tree(root),disk)
    r.previewUnchanged=true
    if(policy==='skip')assert.equal(preview.moves.length,0)
    else{
      assert.equal(preview.moves.length,want.length)
      await host.apply(inv,preview.moves)
      const after=await tree(root)
      for(const row of preview.rows){
        assert.equal(after[row.to],disk[row.from])
        assert.ok(!Object.hasOwn(after,row.from))
      }
      for(const rel of Object.keys(disk))if(!want.includes(rel))assert.equal(after[rel],disk[rel])
      await host.undo(inv.root)
      r.undo=true
    }
  }
  assert.deepEqual(await tree(root),disk)
  r.pass=true
 }catch(e){r.error=e.message}
 finally{
  r.calls=calls
  if(!r.pass)process.exitCode=1
  console.log(JSON.stringify(r))
  assert.equal(path.dirname(area),temp)
  assert.ok(path.basename(area).startsWith('anvil-name-check-'))
  await fs.rm(area,{recursive:true,force:true})
 }
}
;(async()=>{for(const row of cases)await run(row)})()
