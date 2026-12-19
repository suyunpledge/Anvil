import { basename } from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import type { Plugin } from 'vite'

// Bundle workers one at a time, before Rollup retains the main renderer graph.
// In particular ts.worker already contains an entire TypeScript language service.
export function monacoWorkers(): Plugin {
  const resolve = createRequire(import.meta.url).resolve
  const modules = new Map<string, string>()
  const prefix = '\0anvil-monaco:'
  const entries = ['editor/editor', 'language/json/json', 'language/css/css', 'language/html/html', 'language/typescript/ts']
  return {
    name: 'anvil-monaco-workers',
    enforce: 'pre',
    apply: 'build',
    async buildStart() {
      modules.clear()
      for (const entry of entries) {
        const source = 'monaco-editor/esm/vs/' + entry + '.worker'
        const result = await build({
          entryPoints: [resolve(source + '.js')], bundle: true, write: false,
          format: 'iife', platform: 'browser', target: 'chrome126', minify: true, legalComments: 'inline'
        })
        const ref = this.emitFile({ type: 'asset', name: basename(entry) + '.worker.js', source: result.outputFiles[0].contents })
        modules.set(source + '?worker', ref)
      }
    },
    resolveId(id) {
      if (modules.has(id)) return prefix + modules.get(id)
    },
    load(id) {
      if (!id.startsWith(prefix)) return
      const ref = id.slice(prefix.length)
      return 'export default class extends Worker { constructor(options) { super(import.meta.ROLLUP_FILE_URL_' + ref + ', options) } }'
    }
  }
}
