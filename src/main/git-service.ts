import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { GitCommitEntry, GitFileStatus, GitStatusSnapshot } from '../shared/types'

const execFileAsync = promisify(execFile)

async function runGit(dir: string, args: string[], timeout = 30000): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd: dir,
    timeout,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1', LC_ALL: 'C.UTF-8' }
  })
}

function isMissingGit(err: unknown): boolean {
  const code = (err as { code?: string })?.code
  return code === 'ENOENT'
}

function statusError(err: unknown): string {
  const failure = err as { killed?: boolean; stderr?: string }
  if (failure.killed) return 'Git 查询超时，请刷新重试'
  return failure.stderr?.trim() || (err instanceof Error ? err.message : String(err))
}

function parsePorcelain(output: string): { branch: string; changes: GitFileStatus[] } {
  const lines = output.split(/\r?\n/).filter(Boolean)
  let branch = ''
  const changes: GitFileStatus[] = []
  for (const line of lines) {
    if (line.startsWith('## ')) {
      const rest = line.slice(3).trim()
      if (rest.startsWith('No commits yet on ')) branch = rest.slice('No commits yet on '.length)
      else if (rest.startsWith('Initial commit on ')) branch = rest.slice('Initial commit on '.length)
      else branch = rest.split('...')[0].split(' ')[0]
      continue
    }
    if (line.length < 4) continue
    const x = line[0]
    const y = line[1]
    let filePath = line.slice(3).trim()
    // Renamed format: old -> new
    const arrow = filePath.indexOf(' -> ')
    if (arrow >= 0) filePath = filePath.slice(arrow + 4)
    if (filePath.startsWith('"') && filePath.endsWith('"')) filePath = filePath.slice(1, -1)
    const untracked = x === '?' && y === '?'
    const staged = !untracked && x !== ' '
    changes.push({
      path: filePath,
      indexStatus: x === ' ' ? '' : x,
      workStatus: y === ' ' ? '' : y,
      staged,
      untracked
    })
  }
  return { branch: branch || 'HEAD', changes }
}

function parseLog(output: string): GitCommitEntry[] {
  return output
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [hash = '', date = '', author = '', ...msg] = line.split('\t')
      return { hash, date, author, message: msg.join('\t') }
    })
    .filter((c) => Boolean(c.hash))
}

export async function gitStatus(dir: string): Promise<GitStatusSnapshot> {
  if (!dir) return { available: true, isRepo: false, branch: '', changes: [], commits: [] }
  try {
    const check = await runGit(dir, ['rev-parse', '--is-inside-work-tree'])
    if (check.stdout.trim() !== 'true') {
      return { available: true, isRepo: false, branch: '', changes: [], commits: [] }
    }
  } catch (err) {
    if (isMissingGit(err)) {
      return { available: false, isRepo: false, branch: '', changes: [], commits: [], error: '未检测到 Git 命令' }
    }
    const stderr = (err as { stderr?: string }).stderr ?? ''
    const error = /fatal: not a git repository/i.test(stderr) ? undefined : statusError(err)
    return { available: true, isRepo: false, branch: '', changes: [], commits: [], error }
  }

  try {
    const [porcelain, logOut] = await Promise.all([
      runGit(dir, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-b']),
      runGit(dir, ['log', '-n', '15', '--pretty=format:%h%x09%cr%x09%an%x09%s']).catch(() => ({ stdout: '', stderr: '' }))
    ])
    const { branch, changes } = parsePorcelain(porcelain.stdout)
    return {
      available: true,
      isRepo: true,
      branch,
      changes,
      commits: parseLog(logOut.stdout)
    }
  } catch (err) {
    return {
      available: true,
      isRepo: true,
      branch: '',
      changes: [],
      commits: [],
      error: statusError(err)
    }
  }
}

export async function gitInit(dir: string): Promise<boolean> {
  await runGit(dir, ['init'])
  return true
}

export async function gitStage(dir: string, file?: string): Promise<boolean> {
  if (file) await runGit(dir, ['add', '--', file])
  else await runGit(dir, ['add', '-A'])
  return true
}

export async function gitUnstage(dir: string, file?: string): Promise<boolean> {
  try {
    if (file) await runGit(dir, ['reset', 'HEAD', '--', file])
    else await runGit(dir, ['reset', 'HEAD'])
  } catch {
    // 仓库尚无首次提交时，使用 rm --cached
    if (file) await runGit(dir, ['rm', '--cached', '--', file])
    else await runGit(dir, ['rm', '-r', '--cached', '.'])
  }
  return true
}

export async function gitCommit(dir: string, message: string): Promise<string> {
  const clean = message.trim()
  if (!clean) throw new Error('请输入提交说明')
  const { stdout } = await runGit(dir, ['commit', '-m', clean])
  return stdout.trim()
}

export async function gitDiff(dir: string, file: string, staged: boolean): Promise<string> {
  const args = staged
    ? ['-c', 'core.quotepath=false', 'diff', '--cached', '--', file]
    : ['-c', 'core.quotepath=false', 'diff', '--', file]
  const { stdout } = await runGit(dir, args)
  return stdout
}

export async function gitDiscard(dir: string, file: string): Promise<boolean> {
  await runGit(dir, ['checkout', '--', file])
  return true
}
