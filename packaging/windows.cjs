const path = require('node:path')
const fs = require('node:fs/promises')

const { prepareRuntime } = require('./toolchains.cjs')
const lock = require('./toolchains.lock.json')

module.exports = {
  appId: 'com.anvilide.desktop',
  productName: 'Alcor',
  extraMetadata: { productName: 'Alcor' },
  electronVersion: lock.electron.version,
  electronDist: './packaging/electron-dist.cjs',
  npmRebuild: false,
  directories: { output: 'dist/' + require('../package.json').version },
  files: ['out/**/*', 'resources/icon.ico', 'resources/debug-stdio.c', 'resources/run-stdio.c', '!node_modules/**/*'],
  extraResources: [
    ...['@xterm/xterm', '@xterm/addon-fit', 'monaco-editor'].map(name => ({
      from: 'node_modules/' + name, to: 'licenses/' + name,
      filter: ['LICENSE*', 'ThirdPartyNotices*']
    }))
  ],
  afterPack: async context => {
    await prepareRuntime(path.join(context.appOutDir, 'resources', 'runtime'))
    const { rcedit } = await import('rcedit')
    const { productName, version } = context.packager.appInfo
    const executable = path.join(context.appOutDir, productName + '.exe')
    const metadata = {
      icon: path.resolve('resources/icon.ico'),
      'version-string': { FileDescription: productName, ProductName: productName, CompanyName: 'ku-suyun', InternalName: productName, OriginalFilename: productName + '.exe' },
      'file-version': version, 'product-version': version
    }
    for (let attempt = 0; ; attempt++) {
      try { await rcedit(executable, metadata); break }
      catch (error) {
        if (attempt >= 3 || !String(error).includes('Unable to commit changes')) throw error
        await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)))
      }
    }
    // A locally cached Electron may contain a developer-machine Chromium log.
    await fs.rm(path.join(context.appOutDir, 'debug.log'), { force: true })
  },
  win: { signAndEditExecutable: false, target: [{ target: 'nsis', arch: ['x64'] }], icon: 'resources/icon.ico' },
  nsis: {
    installerIcon: 'resources/icon.ico',
    installerHeaderIcon: 'resources/icon.ico',
    uninstallerIcon: 'resources/icon.ico',
    artifactName: 'Alcor-Setup-${version}-win-x64.exe',
    oneClick: true, perMachine: false, runAfterFinish: true, differentialPackage: false,
    createDesktopShortcut: true, createStartMenuShortcut: true,
    include: 'packaging/open-with.nsh', installerLanguages: ['zh_CN', 'en_US']
  }
}

