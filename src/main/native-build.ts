import fs from 'node:fs/promises'
import path from 'node:path'
import { app } from 'electron'
import { isBundled, nativeTool } from './bundled-runtime'
import type { CompilerInfo } from '../shared/types'

export async function stdioBridge(compiler: CompilerInfo, mode: 'run' | 'debug', directory: string): Promise<string> {
  const prebuilt = nativeTool(compiler, mode === 'run' ? 'runBridge' : 'debugBridge')
  if (prebuilt) {
    try { await fs.access(prebuilt); return prebuilt } catch { /* 仍可从源码构建 */ }
  }
  const name = mode + '-stdio.c'
  const target = path.join(directory, name)
  await fs.copyFile(path.join(app.getAppPath(), 'resources', name), target)
  return target
}

export interface CompileStep {
  cmd: string
  args: string[]
  env?: NodeJS.ProcessEnv
  fallback?: CompileStep
}

// Only cache objects from our matched compiler. Link a fresh per-session executable,
// never load an executable from a project cache. The debugger always builds with -g -O0.
export function nativeSteps(compiler: CompilerInfo, file: string, charset: string, bridge: string,
  exe: string, env: NodeJS.ProcessEnv): CompileStep[] {
  const options = [compiler.kind === 'gcc' ? '-std=c17' : '-std=c++17', '-O1', '-Wall', '-Wextra',
    '-fdiagnostics-color=never', '-finput-charset=' + charset, '-fexec-charset=UTF-8']
  // Keep PE headers reproducible in both paths. Do not assume a GNU linker for host tools.
  const link = [...(isBundled(compiler) ? ['-Wl,--no-insert-timestamp'] : []), '-o', exe]
  // An extra preprocessor and linker process cost more than a typical small C compile.
  const policy = process.env.ANVIL_CCACHE
  const useCache = policy === '1' || (policy !== '0' && compiler.kind === 'g++')
  const cache = useCache && nativeTool(compiler, 'ccache')
  if (!cache) {
    return [{ cmd: compiler.path, args: [...options, file, bridge, ...link] }]
  }
  const object = path.join(path.dirname(exe), 'source.o')
  const compile = { cmd: compiler.path, args: [...options, '-c', file, '-o', object] }
  const local = { ...env }
  for (const key of Object.keys(local)) if (/^CCACHE_/i.test(key)) delete local[key]
  local.CCACHE_CONFIGPATH = path.join(path.dirname(cache), 'ccache.conf')
  local.CCACHE_DIR = path.join(app.getPath('userData'), 'build', 'ccache')
  return [
    { cmd: cache, args: [compiler.path, ...compile.args], env: local, fallback: compile },
    { cmd: compiler.path, args: [object, bridge, ...link] }
  ]
}
