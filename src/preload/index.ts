import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { ProjectPreview } from '../shared/types'
import type {
  CompilerInfo,
  DebugAction,
  DebugSnapshot,
  DebugWatch,
  ExitInfo,
  FsEntry,
  GitStatusSnapshot,
  OutChunk,
  ReadResult,
  RunStartResult,
  RunCase,
  WorkspaceFile,
  WorkspaceMatch,
  WorkspaceResults
} from '../shared/types'
import type { WorkAdjustment, WorkPreview } from '../shared/types'

const api = {
  pathForDroppedFile: (file: File): string => webUtils.getPathForFile(file),
  takePendingFiles: (): Promise<string[]> => ipcRenderer.invoke('file:take-pending'),
  resumeUnload: (action: 'close' | 'reload'): void => ipcRenderer.send('window:resume-unload', action),
  onReviewUnload: (cb: (action: 'close' | 'reload') => void) => {
    ipcRenderer.on('window:review-unload', (_event, action) => cb(action))
  },
  onPendingFiles: (cb: () => void) => {
    ipcRenderer.on('file:pending', cb)
    return () => ipcRenderer.removeListener('file:pending', cb)
  },
  openFolder: (): Promise<string | null> => ipcRenderer.invoke('folder:open'),
  pickFolder: (title: string): Promise<string | null> => ipcRenderer.invoke('folder:pick', title),
  setTitleBarColor: (color: string): void => ipcRenderer.send('window:overlay', color),
  rememberFolder: (folder: string): Promise<boolean> => ipcRenderer.invoke('folder:remember', folder),
  openFileDialog: (): Promise<string | null> => ipcRenderer.invoke('file:open'),
  recentFolders: (): Promise<{
    lastFolder: string | null
    recentFolders: string[]
    lastFile: string | null
    recentFiles: string[]
  }> => ipcRenderer.invoke('folder:recent'),
  isDir: (p: string): Promise<boolean> => ipcRenderer.invoke('fs:isdir', p),
  rememberFile: (p: string): Promise<boolean> => ipcRenderer.invoke('fs:remember', p),

  listDir: (dir: string): Promise<FsEntry[]> => ipcRenderer.invoke('fs:list', dir),
  workspaceFiles: (dir: string): Promise<WorkspaceResults<WorkspaceFile>> =>
    ipcRenderer.invoke('workspace:files', dir),
  searchWorkspace: (dir: string, query: string): Promise<WorkspaceResults<WorkspaceMatch>> =>
    ipcRenderer.invoke('workspace:search', dir, query),
  readFile: (p: string): Promise<ReadResult> => ipcRenderer.invoke('fs:read', p),
  writeFile: (p: string, text: string): Promise<boolean> => ipcRenderer.invoke('fs:write', p, text),
  createEntry: (parent: string, name: string, isDir: boolean): Promise<string> =>
    ipcRenderer.invoke('fs:create', parent, name, isDir),
  renameEntry: (oldPath: string, newName: string): Promise<string> =>
    ipcRenderer.invoke('fs:rename', oldPath, newName),
  deleteEntry: (p: string): Promise<boolean> => ipcRenderer.invoke('fs:delete', p),
  revealInFolder: (p: string): Promise<boolean> => ipcRenderer.invoke('fs:reveal', p),

  gitStatus: (dir: string): Promise<GitStatusSnapshot> => ipcRenderer.invoke('git:status', dir),
  gitInit: (dir: string): Promise<boolean> => ipcRenderer.invoke('git:init', dir),
  gitStage: (dir: string, file?: string): Promise<boolean> => ipcRenderer.invoke('git:stage', dir, file),
  gitUnstage: (dir: string, file?: string): Promise<boolean> => ipcRenderer.invoke('git:unstage', dir, file),
  gitCommit: (dir: string, message: string): Promise<string> => ipcRenderer.invoke('git:commit', dir, message),
  gitDiff: (dir: string, file: string, staged: boolean): Promise<string> => ipcRenderer.invoke('git:diff', dir, file, staged),
  gitDiscard: (dir: string, file: string): Promise<boolean> => ipcRenderer.invoke('git:discard', dir, file),

  detectCompilers: (): Promise<CompilerInfo[]> => ipcRenderer.invoke('run:detect'),
  startRun: (file: string, sample?: RunCase): Promise<RunStartResult> => ipcRenderer.invoke('run:start', file, sample),
  sendInput: (sid: number, line: string): Promise<boolean> => ipcRenderer.invoke('run:input', sid, line),
  killRun: (sid: number): Promise<boolean> => ipcRenderer.invoke('run:kill', sid),

  debugStart: (file: string, lines: number[]): Promise<number> => ipcRenderer.invoke('debug:start', file, lines),
  debugAction: (id: number, action: DebugAction, line?: number): Promise<void> => ipcRenderer.invoke('debug:action', id, action, line),
  debugBreakpoint: (id: number, line: number, enabled: boolean): Promise<void> =>
    ipcRenderer.invoke('debug:breakpoint', id, line, enabled),
  debugStop: (id: number): Promise<void> => ipcRenderer.invoke('debug:stop', id),
  debugInput: (id: number, line: string): Promise<boolean> => ipcRenderer.invoke('debug:input', id, line),
  debugWatch: (id: number, action: 'add' | 'remove', expression: string): Promise<DebugWatch[]> =>
    ipcRenderer.invoke('debug:watch', id, action, expression),
  onDebugOutput: (cb: (id: number, text: string) => void) => {
    const listener = (_event: unknown, id: number, text: string) => cb(id, text)
    ipcRenderer.on('debug:output', listener)
    return () => ipcRenderer.removeListener('debug:output', listener)
  },
  onDebugState: (cb: (state: DebugSnapshot) => void) => {
    const listener = (_event: unknown, state: DebugSnapshot) => cb(state)
    ipcRenderer.on('debug:state', listener)
    return () => ipcRenderer.removeListener('debug:state', listener)
  },

  chatModels: (): Promise<string[]> => ipcRenderer.invoke('chat:models'),
  projectSelect: ():Promise<{file:string;undo:boolean}|null> => ipcRenderer.invoke('project:select'),
  projectSend: (model:string,goal:string,viewOnly:boolean):Promise<{read:string[];steps:{file:string;instruction:string}[];unchanged:string[];preview:ProjectPreview|null}> =>
    ipcRenderer.invoke('project:send',model,goal,viewOnly),
  projectApply: (id:string):Promise<{text:string;undo:boolean;undoFile:string;preview:ProjectPreview|null}> => ipcRenderer.invoke('project:apply',id),
  projectUndo: (file:string):Promise<{text:string;undo:boolean;undoFile:string}> => ipcRenderer.invoke('project:undo',file),
  workSelect: (): Promise<{ file: string; undo: boolean } | null> => ipcRenderer.invoke('work:select'),
  workSend: (model: string, prompt: string, viewOnly = false): Promise<{ answer: string; preview: WorkPreview | null }> =>
    ipcRenderer.invoke('work:send', model, prompt, viewOnly),
  workChoice: (id: string, target: number | 'conflicts', choice: WorkAdjustment): Promise<WorkPreview> =>
    ipcRenderer.invoke('work:choice', id, target, choice),
  workApply: (id: string, open: string[]): Promise<{ preview: WorkPreview | null; moved:number; skipped:number }> =>
    ipcRenderer.invoke('work:apply', id, open),
  workUndo: (open: string[]): Promise<boolean> => ipcRenderer.invoke('work:undo', open),
  workCanUndo: (): Promise<boolean> => ipcRenderer.invoke('work:canUndo'),
  workWorkspace: (): Promise<{ directories:string[]; files:string[] }> => ipcRenderer.invoke('work:workspace'),
  chatRelease: (): Promise<void> => ipcRenderer.invoke('chat:release'),
  chatSelect: (suggested?: string): Promise<{ file: string; undo: boolean } | null> => ipcRenderer.invoke('chat:select', suggested),
  chatSend: (model: string, prompt: string, viewOnly = false): Promise<{
    needsFile: boolean; answer: string; tools: string[]; patch: { id: string; line: number; old: string; replacement: string } | null
  }> => ipcRenderer.invoke('chat:send', model, prompt, viewOnly),
  chatApply: (id: string): Promise<{ text: string; undo: boolean }> => ipcRenderer.invoke('chat:apply', id),
  chatUndo: (): Promise<{ text: string; undo: boolean }> => ipcRenderer.invoke('chat:undo'),
  chatDiscard: (): Promise<void> => ipcRenderer.invoke('chat:discard'),
  chatCancel: (): Promise<void> => ipcRenderer.invoke('chat:cancel'),
  termStart: (cwd: string | null): Promise<{ sid: number; cwd: string }> =>
    ipcRenderer.invoke('term:start', cwd),
  termWrite: (sid: number, data: string): Promise<boolean> => ipcRenderer.invoke('term:in', sid, data),
  termKill: (sid: number): Promise<boolean> => ipcRenderer.invoke('term:kill', sid),
  termAlive: (sid: number): Promise<boolean> => ipcRenderer.invoke('term:alive', sid),

  onTermOut: (cb: (payload: { sid: number; data: string }) => void) => {
    const l = (_e: unknown, payload: { sid: number; data: string }) => cb(payload)
    ipcRenderer.on('term:out', l)
    return () => ipcRenderer.removeListener('term:out', l)
  },

  onRunOut: (cb: (chunk: OutChunk) => void) => {
    const l = (_e: unknown, chunk: OutChunk) => cb(chunk)
    ipcRenderer.on('run:out', l)
    return () => ipcRenderer.removeListener('run:out', l)
  },
  onRunExit: (cb: (info: ExitInfo) => void) => {
    const l = (_e: unknown, info: ExitInfo) => cb(info)
    ipcRenderer.on('run:exit', l)
    return () => ipcRenderer.removeListener('run:exit', l)
  },
  onRunNoCompiler: (cb: (info: { need: string }) => void) => {
    const l = (_e: unknown, info: { need: string }) => cb(info)
    ipcRenderer.on('run:no-compiler', l)
    return () => ipcRenderer.removeListener('run:no-compiler', l)
  }
}

contextBridge.exposeInMainWorld('ide', api)

export type IdeApi = typeof api
