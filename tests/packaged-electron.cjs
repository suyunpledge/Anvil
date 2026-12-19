// Run the installer payload with the matching Electron binary and a temporary userData.
// Only used in tests; the production entry point never honors test paths or flags.
const { app, BrowserWindow } = require('electron')
const Module = require('node:module')
const path = require('node:path')
const assert = require('node:assert/strict')
const resources = path.resolve(process.env.ANVIL_TEST_RESOURCES || 'dist/' + require('../package.json').version + '/win-unpacked/resources')
const archive = path.resolve(process.env.ANVIL_TEST_ASAR || path.join(resources, 'app.asar'))
let testWindow

function startPackaged({ hide = true, offline = true } = {}) {
  assert.equal(process.versions.electron, require('../packaging/toolchains.lock.json').electron.version)
  // The packaged app checks appData for pre-rename settings before taking its lock.
  // Keep that lookup, Chromium storage and the command-line open queue in the fixture.
  const profile = app.getPath('userData')
  app.setPath('appData', profile)
  app.setPath('sessionData', profile)
  process.argv.splice(1)
  app.disableHardwareAcceleration()
  app.setAppPath(archive)
  Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true })
  if (offline) global.fetch = async () => Response.json({ models: [] })
  process.env.PATH = [path.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot].join(';')
  for (const key of ['JAVA_HOME', 'KOTLIN_HOME', 'NODE_PATH', 'PYTHONHOME', 'VIRTUAL_ENV']) delete process.env[key]
  const application = new Proxy(app, {
    get(target, key) {
      if (key === 'isPackaged') return true
      const value = target[key]
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  class BackgroundWindow extends BrowserWindow {
    constructor(options) {
      super({ ...options, show: false, webPreferences: { ...options.webPreferences, backgroundThrottling: false } })
      testWindow = this
    }
    show() {}
    focus() {}
  }
  const load = Module._load
  Module._load = function (name, ...args) {
    const result = load.call(this, name, ...args)
    if (name !== 'electron') return result
    return new Proxy(result, { get(target, key) {
      if (key === 'app') return application
      if (key === 'BrowserWindow' && hide) return BackgroundWindow
      return target[key]
    } })
  }
  if (process.env.ANVIL_TRACE_TEST_COMPILE) {
    const cp = require('node:child_process')
    const original = cp.spawn
    cp.spawn = (file, ...args) => {
      const started = Date.now()
      const child = original(file, ...args)
      const name = path.basename(file)
      console.log('spawn', name)
      child.once('close', code => console.log('close', name, code, Date.now() - started, 'ms'))
      return child
    }
  }
  try {
    require(path.join(archive, 'out/main/index.js'))
    assert.equal(app.getPath('userData'), profile)
  }
  finally { Module._load = load }
}

async function checkRuntime(contents) {
  const tools = await contents.executeJavaScript('window.ide.detectCompilers()')
  assert.equal(tools.length, 7)
  for (const tool of tools) assert.ok(tool.path.startsWith(path.join(resources, 'runtime') + path.sep), tool.path)
  for (const label of ['editorWorkerService', 'json', 'html', 'css', 'typescript']) {
    // Monaco 0.52 workers initialize on the first message, then acknowledge $initialize.
    const ping = async name => {
      const worker = self.MonacoEnvironment.getWorker('', name)
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error('Worker timed out ' + name)), 15000)
          worker.onerror = e => { clearTimeout(timer); reject(Error(name + ': ' + e.message)) }
          worker.onmessage = ({ data }) => {
            if (data?.type !== 1 || data.seq !== '1') return
            clearTimeout(timer)
            if (data.err) reject(Error(JSON.stringify(data.err)))
            else resolve()
          }
          worker.postMessage('vs/editor/editor.worker')
          worker.postMessage({ vsWorker: 1, req: '1', type: 0, channel: 'default', method: '$initialize', args: [1, null, 'vs/editor/editor.worker'] })
        })
      } finally { worker.terminate() }
    }
    await contents.executeJavaScript('(' + ping + ')(' + JSON.stringify(label) + ')', true)
  }
  console.log('PASS Electron', process.versions.electron, 'isolated packaged tools and five Monaco workers')
}
module.exports = { startPackaged, checkRuntime, getTestWindow: () => testWindow }
