// Windows x64 only. Downloads and probes run on the build machine, never at install/startup.
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { createHash, randomUUID } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const lock = require('./toolchains.lock.json')
const layout = require('../src/shared/runtime-layout.json')
const project = path.resolve(__dirname, '..')
const cache = path.resolve(process.env.ANVIL_RUNTIME_CACHE || path.join(process.env.LOCALAPPDATA || os.homedir(), 'AnvilIDE', 'toolchain-cache'))
const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
const options = { windowsHide: true, timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }
const archiveName = asset => asset.filename || path.basename(new URL(asset.url).pathname)

async function verify(file, asset) {
  const hash = createHash(asset.sha256 ? 'sha256' : 'sha512')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  const valid = asset.sha256 ? hash.digest('hex') === asset.sha256 : 'sha512-' + hash.digest('base64') === asset.integrity
  if (!valid) throw Error('工具链校验失败，已停止打包，请核对缓存文件 ' + file)
}

async function archive(asset) {
  const target = path.join(cache, archiveName(asset))
  if (!fs.existsSync(target)) {
    if (process.env.ANVIL_OFFLINE === '1') throw Error('离线缓存缺少 ' + target)
    await fsp.mkdir(cache, { recursive: true })
    const part = target + '.' + randomUUID() + '.part'
    try {
      execFileSync(path.join(system, 'curl.exe'), [
        '--proto', '=https', '--proto-redir', '=https', '--fail', '--location', '--silent', '--show-error',
        '--retry', '2', '--connect-timeout', '30', '--max-time', '1800', '--ssl-revoke-best-effort',
        '--output', part, asset.url
      ], { ...options, timeout: 5500000, stdio: 'inherit' })
      await verify(part, asset)
      await fsp.rename(part, target)
    } finally {
      await fsp.rm(part, { force: true })
    }
  }
  await verify(target, asset)
  return target
}

function extract(file, dest, strip = 1, extra = []) {
  fs.mkdirSync(dest, { recursive: true })
  if (file.endsWith('.7z')) {
    execFileSync(require('7zip-bin').path7za, ['x', '-y', '-mmt1', '-o' + dest, file, ...extra],
      { ...options, timeout: 600000, stdio: ['ignore', 'ignore', 'inherit'] })
  } else {
    execFileSync(path.join(system, 'tar.exe'), ['-xf', file, '-C', dest, '--strip-components=' + strip, ...extra],
      { ...options, timeout: 600000 })
  }
}

async function electronDist({ packager }) {
  const dir = await packager.info.tempDirManager.getTempDir({ prefix: 'anvil-electron' })
  extract(await archive(lock.electron), dir, 0)
  return dir
}

function runtimeEnv(root) {
  const env = {}
  for (const key of ['SystemRoot', 'windir', 'ComSpec', 'TEMP', 'TMP', 'PATHEXT', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemDrive']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return {
    ...env, GOMAXPROCS: '1', UV_THREADPOOL_SIZE: '1', PYTHONDONTWRITEBYTECODE: '1',
    JAVA_HOME: path.join(root, 'jdk'), KOTLIN_HOME: path.join(root, 'kotlinc'),
    PATH: [...['bin', 'mingw64/bin', 'python', 'jdk/bin', 'kotlinc/bin'].map(dir => path.join(root, dir)), system, path.dirname(system)].join(';')
  }
}

function packageDir(name, parent = __dirname) {
  return path.dirname(require.resolve(name + '/package.json', { paths: [parent] }))
}

async function installTsx(root) {
  // Use the actual dependency of tsx, not Vite's potentially different esbuild.
  const tsx = packageDir('tsx')
  const esbuild = packageDir('esbuild', tsx)
  const native = packageDir('@esbuild/win32-x64', esbuild)
  for (const [name, from] of [['tsx', tsx], ['esbuild', esbuild], ['@esbuild/win32-x64', native]]) {
    await fsp.cp(from, path.join(root, 'node_modules', name), {
      recursive: true, filter: file => path.basename(file) !== 'node_modules'
    })
  }
}

// GCC 16.2's if-exists expansion splits the resolved manifest path at spaces.
// This toolchain ships the object, so let GCC's standard %s lookup pass it as
// one linker argument. Keep the upstream shared-library guard and CRT ordering.
function manifestSpecs(dump) {
  const entry = dump.replace(/\r\n/g, '\n').split('\n\n').find(block => block.startsWith('*endfile:\n'))
  const optional = '%:if-exists(default-manifest.o%s)'
  if (!entry?.includes('%{!shared:' + optional + '}') || entry.split(optional).length !== 2) {
    throw Error('GCC endfile 规则已变化，请重新检查 Windows 清单和带空格的安装路径')
  }
  return entry.replace(optional, 'default-manifest.o%s') + '\n\n'
}

async function prepareLinker(root, env, invoke) {
  const [specs, manifest] = layout.winLinker.map(file => path.join(root, file))
  const gcc = path.join(root, layout.gcc[0])
  await fsp.access(manifest)
  await fsp.writeFile(specs, manifestSpecs(invoke(gcc, ['-dumpspecs'])), { flag: 'wx' })
  // -B exercises a path with spaces even on builders whose workspace and TEMP have none.
  const probe = await fsp.mkdtemp(path.join(os.tmpdir(), 'Anvil IDE linker-'))
  try {
    await fsp.copyFile(manifest, path.join(probe, 'default-manifest.o'))
    const prefix = '-B' + probe + '/'
    const exe = path.join(probe, 'hello.exe')
    for (const kind of ['gcc', 'g++']) {
      const driver = path.join(root, layout[kind][0])
      const found = invoke(driver, [prefix, '-print-file-name=default-manifest.o'])
      if (await fsp.realpath(found) !== await fsp.realpath(path.join(probe, 'default-manifest.o'))) {
        throw Error('GCC 路径验证未命中临时目录')
      }
      execFileSync(driver, [prefix, '-x', kind === 'gcc' ? 'c' : 'c++', '-', '-o', exe],
        { ...options, cwd: probe, env, stdio: 'pipe', input: 'int main(void) { return 0; }\n' })
      const sections = invoke(path.join(root, 'mingw64/bin/objdump.exe'), ['-h', exe])
      if (!/\s\.rsrc\s/.test(sections)) throw Error('Windows 程序清单未链接 ' + kind)
    }
    console.log('  C and C++ passed manifest link check with spaces')
  } finally { await fsp.rm(probe, { recursive: true, force: true, maxRetries: 5 }) }
}

async function finalize(root) {
  const env = runtimeEnv(root)
  const file = key => path.join(root, layout[key][0])
  const invoke = (exe, args) => execFileSync(exe, args, { ...options, env, cwd: root }).trim()
  const javaArgs = ['-Xmx256m', '-XX:ActiveProcessorCount=1', '-XX:+UseSerialGC']
  const versions = {}
  function check(key, exe, args, expected) {
    const text = invoke(exe, args)
    if (!text.includes(expected)) throw Error(key + ' 版本与锁文件不符 ' + text.slice(0, 200))
    versions[key] = text.split(/\r?\n/)[0].slice(0, 120)
    console.log(' ', key, versions[key])
  }
  check('gcc', file('gcc'), ['--version'], lock.gcc.version)
  check('g++', file('g++'), ['--version'], lock.gcc.version)
  await prepareLinker(root, env, invoke)
  check('gdb', file('gdb'), ['-nx', '--version'], lock.gcc.gdb)
  check('ccache', file('ccache'), ['--version'], lock.ccache.version)
  const config = ['--config-path', path.join(root, 'bin/ccache.conf'), '--get-config']
  for (const [name, expected] of [['remote_storage', ''], ['direct_mode', 'false'], ['compiler_check', 'content']]) {
    if (invoke(file('ccache'), [...config, name]) !== expected) throw Error('编译缓存配置无效 ' + name)
  }
  check('python', file('python'), ['-I', '--version'], lock.python.version)
  invoke(file('python'), ['-I', '-B', '-c', 'import ssl, sqlite3, venv, pip'])
  check('node', file('node'), ['--version'], lock.node.version)
  check('java', file('java'), [...javaArgs.map(arg => '-J' + arg), '--version'], lock.java.version.split('+')[0])
  const java = path.join(root, 'jdk/bin/java.exe')
  invoke(java, [...javaArgs, '--version'])
  const kotlin = require('node:child_process').spawnSync(java, [...javaArgs, '-Dkotlin.home=' + env.KOTLIN_HOME,
    '-cp', path.join(root, 'kotlinc/lib/*'), 'org.jetbrains.kotlin.cli.jvm.K2JVMCompiler', '-version'], { ...options, env, cwd: root })
  const info = (kotlin.stdout || '') + (kotlin.stderr || '')
  if (kotlin.status !== 0 || !info.includes('kotlinc-jvm ' + lock.kotlin.version)) throw Error('Kotlin 启动失败 ' + (kotlin.error || info))
  versions.kotlin = 'kotlinc-jvm ' + lock.kotlin.version
  check('typescript', path.join(root, 'node_modules/@typescript/typescript-win32-x64/lib/tsc.exe'), ['--version'], lock.typescript.version)
  check('tsx', file('node'), [file('typescript'), '--version'], require('../package.json').dependencies.tsx)
  versions.typescript = 'TypeScript ' + lock.typescript.version + ' / ' + versions.tsx
  await fsp.mkdir(path.join(root, 'native'), { recursive: true })
  for (const name of ['run-stdio', 'debug-stdio']) {
    invoke(file('gcc'), ['-std=c17', '-O2', '-fno-ident', '-Wall', '-Wextra', '-Werror',
      '-c', path.join(project, 'resources', name + '.c'), '-o', path.join(root, 'native', name + '.o')])
  }
  const sizes = {}
  for (const rel of new Set(Object.values(layout).flat())) {
    const stat = await fsp.stat(path.join(root, rel))
    if (!stat.isFile() || !stat.size) throw Error('缺少运行组件 ' + rel)
    sizes[rel] = stat.size
  }
  await fsp.copyFile(path.join(__dirname, 'toolchains.lock.json'), path.join(root, 'sources.json'))
  await fsp.writeFile(path.join(root, 'toolchains.json'), JSON.stringify({ schema: 1, versions, sizes }, null, 2) + '\n')
}

async function prepareRuntime(root) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('请在 Windows x64 下构建')
  await fsp.mkdir(path.dirname(root), { recursive: true })
  await fsp.mkdir(root) // Never merge old binaries or personal files into a release.
  const unpack = async (key, dest, strip, extra) => {
    console.log('  unpacking', key, lock[key].version)
    extract(await archive(lock[key]), path.join(root, dest), strip, extra)
  }
  await unpack('gcc', '.', 0, ['-x!mingw64\\bin\\ccache.exe'])
  await unpack('node', 'bin', 1, ['--exclude=*/install_tools.bat'])
  await unpack('python', 'python', 1, ['tools'])
  await unpack('kotlin', '.', 0)
  await unpack('typescript', 'node_modules/typescript')
  await unpack('typescriptNative', 'node_modules/@typescript/typescript-win32-x64')
  await unpack('ccache', 'licenses/ccache')
  await fsp.rename(path.join(root, 'licenses/ccache/ccache.exe'), path.join(root, 'bin/ccache.exe'))
  for (const asset of lock.licenses) {
    await fsp.copyFile(await archive(asset), path.join(root, 'licenses', asset.filename))
  }
  await fsp.cp(path.join(__dirname, 'bin'), path.join(root, 'bin'), { recursive: true })
  await installTsx(root)
  await unpack('java', 'jdk')
  await finalize(root)
}

async function fetchAll() {
  for (const asset of Object.values(lock).flat()) {
    console.log('  verifying', archiveName(asset))
    await archive(asset)
  }
}

module.exports = { prepareRuntime, electronDist, verify, manifestSpecs }
if (require.main === module) {
  const [, , command, output] = process.argv
  const task = command === '--fetch' ? fetchAll()
    : command === '--prepare' && output ? prepareRuntime(path.resolve(output))
      : Promise.reject(Error('usage: node packaging/toolchains.cjs --fetch | --prepare <new directory>'))
  task.catch(error => { console.error(error); process.exitCode = 1 })
}
