// 主进程 ↔ 渲染进程 的 IPC 契约类型

export interface FsEntry {
  name: string
  path: string
  isDir: boolean
  size: number
}

export interface ReadResult {
  canonicalPath?: string
  text: string
  encoding: 'utf-8' | 'gbk' | 'latin1'
}

export interface WorkspaceFile {
  path: string
  relative: string
}

export interface WorkspaceMatch extends WorkspaceFile {
  line: number
  column: number
  preview: string
}

export interface WorkspaceResults<T> {
  items: T[]
  limited: boolean
}

export interface CompilerInfo {
  kind: 'gcc' | 'g++' | 'python' | 'node' | 'java' | 'kotlin' | 'typescript'
  path: string
  version: string
  /** 配套的 JVM 或 Node.js 可执行文件。 */
  runtimePath?: string
}

export type OutChunk = { sid: number; stream: 'stdout' | 'stderr'; text: string }
export interface RunCase { input: string; expected: string }
export interface RunVerdict { passed: boolean; message: string }
export type ExitInfo = { sid: number; code: number | null; signal?: string; verdict?: RunVerdict }

export interface AnvilStatus {
  running: boolean
  startedByUs: boolean
  health: Record<string, unknown> | null
  token: string | null
  error: string | null
  adapters: Array<{ key: string; label: string; bad?: boolean }>
  integrations: Record<string, unknown> | null
}

export interface ApiResponse<T = unknown> {
  status: number
  data: T | null
  error?: string
}

export interface RunStartResult {
  sid: number
  compileNeeded: boolean
  compiler: CompilerInfo | null
  reason?: string
}

export type DebugAction = 'continue' | 'next' | 'stepIn' | 'stepOut' | 'toCursor'
export type DebugPhase = 'building' | 'running' | 'paused' | 'stopping' | 'ended' | 'error'

export interface DebugWatch {
  expression: string
  value?: string
  error?: string
}

export interface DebugSnapshot {
  id: number
  file: string
  phase: DebugPhase
  message: string
  location?: { file: string; line: number; functionName: string }
  variables: Array<{ name: string; value: string; argument: boolean }>
  watches: DebugWatch[]
  details?: string
}

// Anvil SSE 事件（宽松类型：不同 kind 载荷不同，渲染层按 kind 分支）
export interface WoEvent {
  kind: string
  wo_id?: string
  [key: string]: unknown
}
export type WorkChoice = 'move' | 'skip' | 'rename'
export type WorkAdjustment = WorkChoice | { group: number }
export interface WorkPreviewRow {
  fileId: number
  from: string
  requested: string
  to: string | null
  choice: WorkChoice
  reason: string
  canKeep: boolean
  conflict: boolean
}
export interface WorkPreview {
  id: string
  groups: string[]
  rows: WorkPreviewRow[]
}
export interface ProjectPreview { id:string; file:string; relative:string; old:string; replacement:string; left:number }

export interface GitFileStatus {
  path: string
  indexStatus: string
  workStatus: string
  staged: boolean
  untracked: boolean
}

export interface GitCommitEntry {
  hash: string
  date: string
  author: string
  message: string
}

export interface GitStatusSnapshot {
  available: boolean
  isRepo: boolean
  branch: string
  changes: GitFileStatus[]
  commits: GitCommitEntry[]
  error?: string
}
