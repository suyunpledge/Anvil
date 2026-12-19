import { resolve } from 'path'
import { monacoWorkers } from './packaging/monaco-workers'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts') }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    // Monaco 0.52 discards both promise results when it schedules word highlighting.
    // Its own error handler ignores expected cancellations and surfaces other errors.
    plugins: [monacoWorkers(), {
      name: 'monaco-word-highlight-cancellation',
      enforce: 'pre',
      transform(source, id) {
        if (!id.endsWith('/wordHighlighter/browser/wordHighlighter.js')) return
        return source.replace(/(this\.runDelayer\.trigger\([^\n]+?\}\));/g, '$1.catch(onUnexpectedError);')
      }
    }],
    build: {
      reportCompressedSize: false,
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/renderer/index.html') }
      }
    }
  }
})
