import { releaseModel } from './model-session'
import { modelReply } from './model-response'
import { AgentTasks } from './agent-tasks'
import fs from 'node:fs/promises'
import { generate, modelEndpoint, models, type Message } from './local-chat'
import { modelOptions } from './model-protocol'
import { app, dialog, ipcMain, type BrowserWindow } from 'electron'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { EditHistory, snapshot } from './chat-files'
import { WorkFiles, previewChoices, sourcePath, type Inventory, type Move } from './work-files'
import type { WorkAdjustment, WorkPreview } from '../shared/types'
import { planWork } from './work-planner'
import { planProject, type ProjectEdit, type ProjectResult } from './code-project'

type Patch = { id: string; file: string; before: string; after: string; line: number; old: string; replacement: string }
export function registerChat(window: () => BrowserWindow) {
  const history = new EditHistory(path.join(app.getPath('userData'), 'chat-undo'))
  const work = new WorkFiles(path.join(app.getPath('userData'), 'work-undo'),
    [app.getPath('userData'), app.getAppPath(), path.dirname(app.getPath('exe')), process.env.SystemRoot, process.env.ProgramFiles,
      process.env['ProgramFiles(x86)']].filter((p): p is string => Boolean(p)))
  let workRoot = '', rootId = ''
  let projectRoot = '', projectIdentity = '', projectToken = ''
  let projectPlan: ProjectResult | undefined
  const projectApplied: ProjectEdit[] = []
  function projectPreview() {
    const edit = projectPlan?.edits[0]
    return edit ? {id:projectToken,file:edit.file,relative:edit.relative,old:edit.before,replacement:edit.after,left:projectPlan!.edits.length} : null
  }
  type Plan = WorkPreview & { inv: Inventory; proposals: Move[]; moves: Move[] }
  let plan: Plan | undefined
  const view = (p: Plan) => ({id:p.id, rows:p.rows, groups:p.groups})
  async function revise(current: Plan, signal: AbortSignal, target?: number | 'conflicts', choice?: WorkAdjustment) {
    let proposals = current.proposals
    const regroup = choice && typeof choice === 'object'
    const choices = regroup ? previewChoices(current.rows) : previewChoices(current.rows, target, choice)
    if (regroup) {
      const move = proposals.find(m => m.file.id === target)
      if (!move || !Number.isInteger(choice.group) || choice.group < 0 || choice.group >= current.groups.length)
        throw new Error('请选择本批预览中的分组')
      const folder = current.groups[choice.group]
      if (path.posix.dirname(sourcePath(move.file)).toLowerCase() === folder.toLowerCase())
        throw new Error('文件已在该目录，如需留在原处请选择跳过')
      proposals = proposals.map(m => m === move ? { ...m, folder } : m)
      if (choices.get(move.file.id) === 'rename') choices.set(move.file.id, 'move')
    }
    const next = await work.review(current.inv, proposals, choices, signal)
    signal.throwIfAborted()
    if (plan !== current) throw new Error('整理提议已过期')
    if (JSON.stringify(next.rows) !== JSON.stringify(current.rows))
      plan = { ...current, proposals, ...next, id:randomUUID() }
    return plan!
  }
  let file = ''
  let transcript: Message[] = []
  let workDiscussion: Message[] = []
  let draft: Patch | undefined
  const tasks = new AgentTasks()
  function clearState(): void {
    file = ''
    workRoot = rootId = ''
    projectRoot = projectIdentity = projectToken = ''
    projectPlan = undefined
    projectApplied.length = 0
    plan = undefined
    draft = undefined
    transcript = []
    workDiscussion = []
  }
  function reset() {
    tasks.cancel('授权已释放')
    clearState()
  }
  ipcMain.handle('chat:models', models)
  ipcMain.handle('project:select', () => tasks.run(async signal => {
    const choice = await dialog.showOpenDialog(window(), {title:'授权 Code 读取项目并提议逐文件修改',properties:['openDirectory']})
    if(choice.canceled) return null
    const auth = await work.select(choice.filePaths[0])
    signal.throwIfAborted()
    clearState()
    projectRoot = auth.root
    projectIdentity = auth.identity
    return {file:projectRoot,undo:false}
  }))
  ipcMain.handle('project:send', (_e, model:string, goal:string, viewOnly:boolean) => tasks.run(async signal => {
    if(!projectRoot || projectPlan || viewOnly !== false || typeof goal!=='string') throw new Error('请授权项目并启用修改提议')
    const result = await planProject(work,projectRoot,projectIdentity,model,goal,signal)
    signal.throwIfAborted()
    projectPlan = result.edits.length ? result : undefined
    projectToken = randomUUID()
    const unchanged=result.steps.filter(s=>!result.edits.some(e=>e.relative===s.file)).map(s=>s.file)
    return {read:result.read,steps:result.steps,unchanged,preview:projectPreview()}
  }, 360000))
  ipcMain.handle('project:apply', (_e, id:string) => tasks.run(async signal => {
    const current = projectPlan, edit = current?.edits[0]
    const root = projectRoot
    if(!current || !edit || id!==projectToken || await work.authorize(root)!==projectIdentity) throw new Error('项目提议已过期')
    for(const [relative,expected] of current.versions) {
      signal.throwIfAborted()
      if(await snapshot(path.join(root,relative))!==expected) throw new Error('项目源码已变化，请放弃剩余提议并重新规划：'+relative)
    }
    const text = await history.change(edit.file,edit.before,edit.after,signal)
    signal.throwIfAborted()
    projectApplied.push(edit)
    current.versions.set(edit.relative,text)
    current.edits.shift()
    if(!current.edits.length) projectPlan=undefined
    projectToken=randomUUID()
    return {text,undo:true,preview:projectPreview(),undoFile:edit.file}
  }))
  ipcMain.handle('project:undo', (_e, file:string) => tasks.run(async signal => {
    const edit=projectApplied.at(-1)
    if(!edit || file!==edit.file || projectPlan || await work.authorize(projectRoot)!==projectIdentity) throw new Error('没有可撤销的项目修改')
    const text=await history.change(file,edit.after,undefined,signal)
    projectApplied.pop()
    return {text,undo:Boolean(projectApplied.length),undoFile:projectApplied.at(-1)?.file ?? ''}
  }))
  ipcMain.handle('work:select', () => tasks.run(async signal => {
    const choice = await dialog.showOpenDialog(window(), { title: '授权 Work 查找与整理此目录及其子目录', properties: ['openDirectory'] })
    if (choice.canceled) return null
    const { root, identity } = await work.select(choice.filePaths[0])
    const undo = await work.canUndo(root)
    signal.throwIfAborted()
    const discussion = workDiscussion
    clearState()
    transcript = discussion
    workRoot = root; rootId = identity
    return { file: root, undo }
  }))
  ipcMain.handle('work:workspace', () => tasks.run(async signal => {
    if (!workRoot || await work.authorize(workRoot) !== rootId) throw new Error('请重新授权工作目录')
    const directories:string[] = []
    const inventory = await work.inventory(workRoot, signal, directory => { directories.push(directory); return true })
    if (inventory.identity !== rootId || await work.authorize(workRoot) !== rootId) throw new Error('目录已变化，请重新授权')
    return { directories, files: inventory.files.map(sourcePath) }
  }))
  ipcMain.handle('work:send', (_e, model: string, prompt: string, viewOnly?: boolean) => tasks.run(async signal => {
    if (file || projectRoot || plan || draft) throw new Error('请先处理已有授权或提议')
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length>4000) throw new Error('请输入 1 至 4000 个字符')
    if (!workRoot) {
      const message = await modelReply(await modelEndpoint(model,signal), {
        model, ...modelOptions(model,'work'),
        options:{num_ctx:8192,num_predict:900},
        messages:[{role:'system',content:'你是 Anvil Work 本地工作助手。用中文直接回答问题。当前没有授权工作目录；需要实际查找或移动文件时，引导用户在工作区授权目录。'},...workDiscussion,{role:'user',content:prompt}]
      }, signal)
      const answer=message.content?.trim()
      if(!answer) throw new Error('本地模型没有返回消息，请重试')
      signal.throwIfAborted()
      workDiscussion=[...workDiscussion,{role:'user' as const,content:prompt},{role:'assistant' as const,content:answer}].slice(-8)
      return {answer,preview:null}
    }
    const inv = await work.inventory(workRoot, signal)
    if (inv.identity !== rootId) throw new Error('目录已被替换，请重新授权')
    const result = await planWork(model, prompt, inv, signal, transcript, viewOnly === true, work.readShortText.bind(work))
    signal.throwIfAborted()
    if (viewOnly && result.moves.length) throw new Error('只读任务不能生成移动提议')
    const review = result.moves.length ? await work.review(inv,result.moves,undefined,signal) : null
    signal.throwIfAborted()
    const groups = [...new Set(result.moves.map(m => m.folder))]
    // Keep only the source objects already checked against the full inventory.
    // Applying a preview still validates their stamps and parent directories on disk.
    plan = review ? { id: randomUUID(), inv: { ...inv, files: result.moves.map(m => m.file) },
      proposals: result.moves, groups, ...review } : undefined
    transcript = [...transcript, { role: 'user' as const, content: prompt }, { role: 'assistant' as const, content: result.answer.slice(0, 1000) }].slice(-4)
    return { answer: result.answer, preview:plan ? view(plan) : null }
  }, 150000))
  ipcMain.handle('work:choice', (_e, id: string, target: number | 'conflicts', choice: WorkAdjustment) => tasks.run(async signal => {
    if (!plan || id !== plan.id) throw new Error('整理提议已过期')
    return view(await revise(plan,signal,target,choice))
  }))
  ipcMain.handle('work:apply', (_e, id: string, open: string[]) => tasks.run(async signal => {
    if (!plan || id !== plan.id || plan.inv.root !== workRoot) throw new Error('整理提议已过期')
    const current = await revise(plan,signal)
    if (current.id !== id) return {preview:view(current), moved:0, skipped:0}
    const moved = current.moves.length, skipped = current.rows.length - moved
    if (moved) {
      work.checkOpen(workRoot, current.moves, open)
      await work.apply(current.inv, current.moves, signal)
      signal.throwIfAborted()
    }
    transcript.push({ role: 'user', content: '工具结果：已移动 '+moved+' 个，跳过 '+skipped+' 个。' })
    plan = undefined
    return {preview:null, moved, skipped}
  }))
  ipcMain.handle('work:undo', (_e, open: string[]) => tasks.run(async signal => {
    if (!workRoot || plan || rootId !== await work.authorize(workRoot)) throw new Error('请先授权目录并处理当前提议')
    const undo = await work.undo(workRoot, open, signal)
    signal.throwIfAborted()
    transcript.push({ role: 'user', content: '工具结果：上次整理已撤销。' })
    return undo
  }))
  ipcMain.handle('work:canUndo', () => tasks.run(async () => Boolean(workRoot) && work.canUndo(workRoot)))
  ipcMain.handle('chat:select', (_e, suggested?: string) => tasks.run(async signal => {
    const choice = await dialog.showOpenDialog(window(), { title: '授权 AI 读取并提议修改这个文件', defaultPath: typeof suggested === 'string' && path.isAbsolute(suggested) ? suggested : undefined, properties: ['openFile'] })
    if (choice.canceled) return null
    const target = choice.filePaths[0]
    await snapshot(target)
    const canonical = await fs.realpath(target)
    const profileRelative = path.relative(await fs.realpath(app.getPath('userData')), canonical)
    if (!profileRelative.startsWith('..' + path.sep) && profileRelative !== '..' && !path.isAbsolute(profileRelative))
      throw new Error('IDE 的内部数据文件不能授权给 AI')
    const undo = await history.canUndo(canonical)
    signal.throwIfAborted()
    clearState()
    file = canonical
    return { file, undo }
  }))
  ipcMain.handle('chat:release', () => {
    reset()
    return releaseModel()
  })
  ipcMain.handle('chat:cancel', () => tasks.cancelGeneration())
  ipcMain.handle('chat:discard', () => tasks.run(async () => { draft = undefined; plan = undefined; projectPlan=undefined; projectToken='' }))
  ipcMain.handle('chat:send', (_e, model: string, prompt: string, viewOnly?: boolean) => tasks.run(async signal => {
    if (workRoot || projectRoot || draft) throw new Error('请先解除目录授权或处理上一次修改提议')
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8000) throw new Error('请输入 1 至 8000 个字符')
    const before = file ? await snapshot(file) : ''
    const result = await generate(model, prompt, file, before, transcript, signal, viewOnly === true)
    signal.throwIfAborted()
    if (viewOnly && result.draft) throw new Error('只读任务不能生成修改提议')
    if (result.needsFile) return { needsFile: true, answer: result.answer, tools: [], patch: null }
    draft = result.draft ? { ...result.draft, id: randomUUID(), file, before } : undefined
    transcript = [...transcript, { role: 'user' as const, content: prompt }, { role: 'assistant' as const, content: result.answer }].slice(-8)
    return { needsFile: false, answer: result.answer, tools: result.tools, patch: draft ? { id: draft.id, old: draft.old, replacement: draft.replacement, line: draft.line } : null }
  }, 150000))
  ipcMain.handle('chat:apply', (_e, id: string) => tasks.run(async signal => {
    if (!draft || draft.id !== id || draft.file !== file) throw new Error('提议已过期')
    const text = await history.change(file, draft.before, draft.after, signal)
    signal.throwIfAborted()
    draft = undefined
    transcript.push({ role: 'user', content: '工具结果：用户已应用修改。' })
    return { text, undo: true }
  }))
  ipcMain.handle('chat:undo', () => tasks.run(async signal => {
    if (!file || draft) throw new Error('请先选择目标文件并处理当前提议')
    const text = await history.change(file, await snapshot(file), undefined, signal)
    signal.throwIfAborted()
    transcript.push({ role: 'user', content: '工具结果：用户已撤销上次修改。' })
    return { text, undo: await history.canUndo(file) }
  }))
  return reset
}
