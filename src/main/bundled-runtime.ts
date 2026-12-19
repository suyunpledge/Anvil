import fs from 'node:fs/promises'
import path from 'node:path'
import { app } from 'electron'
import layout from '../shared/runtime-layout.json'
import type { CompilerInfo } from '../shared/types'

type Group = keyof typeof layout
type NativeTool = 'ccache' | 'runBridge' | 'debugBridge' | 'gdb'
interface Bundle {
  tools: Partial<Record<CompilerInfo['kind'], CompilerInfo>>
  native: Partial<Record<NativeTool, string>>
}
let bundle: Bundle = { tools: {}, native: {} }

// Paths come only from the application, never from a project, PATH or the manifest.
// The manifest records probes from the verified build. Recheck the local files cheaply.
export async function readBundle(): Promise<Bundle['tools']> {
  const next: Bundle = { tools: {}, native: {} }
  bundle = next
  if (!app.isPackaged || process.platform !== 'win32' || !process.resourcesPath) return next.tools
  const root = path.join(process.resourcesPath, 'runtime')
  try {
    const file = path.join(root, 'toolchains.json')
    if ((await fs.stat(file)).size > 65536) return next.tools
    const manifest = JSON.parse(await fs.readFile(file, 'utf8'))
    if (manifest?.schema !== 1 || !manifest.sizes || !manifest.versions) return next.tools
    const valid = new Set<string>()
    await Promise.all([...new Set(Object.values(layout).flat())].map(async rel => {
      try {
        const stat = await fs.stat(path.join(root, rel))
        if (stat.isFile() && stat.size > 0 && stat.size === manifest.sizes[rel]) valid.add(rel)
      } catch { /* 某一工具缺失时仅回退该工具 */ }
    }))
    const ready = (group: Group) => layout[group].every(file => valid.has(file))
    const exe = (group: Group) => path.join(root, layout[group][0])
    const add = (kind: CompilerInfo['kind'], runtimePath?: string) => {
      const version = manifest.versions[kind]
      if (ready(kind) && typeof version === 'string' && version && version.length <= 120) {
        next.tools[kind] = { kind, path: exe(kind), version, ...(runtimePath ? { runtimePath } : {}) }
      }
    }
    if (ready('winLinker')) { add('gcc'); add('g++') }
    add('python'); add('node'); add('java', path.join(root, layout.java[1]))
    if (next.tools.java) add('kotlin', next.tools.java.runtimePath)
    if (next.tools.node) add('typescript', next.tools.node.path)
    for (const name of ['ccache', 'runBridge', 'debugBridge', 'gdb'] as const) {
      if (ready(name)) next.native[name] = exe(name)
    }
  } catch { /* 开发版、旧版或缺少清单时使用系统探测 */ }
  return next.tools
}

export function isBundled(tool: CompilerInfo): boolean {
  return bundle.tools[tool.kind]?.path === tool.path
}

export function nativeTool(compiler: CompilerInfo, name: NativeTool): string | undefined {
  if ((compiler.kind === 'gcc' || compiler.kind === 'g++') && isBundled(compiler)) return bundle.native[name]
}
