const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const cp = require('node:child_process')
const Module = require('node:module')
const layout = require('../src/shared/runtime-layout.json')
const { verify, manifestSpecs } = require('../packaging/toolchains.cjs')

test('GCC path fix preserves CRT ordering and excludes shared libraries', () => {
  const body = 'start.o%s %{!shared:%:if-exists(default-manifest.o%s)} crtend.o%s'
  const dump = '*startfile:\r\nother\r\n\r\n*endfile:\r\n' + body + '\r\n\r\n*lib:\r\nnext'
  assert.equal(manifestSpecs(dump), '*endfile:\nstart.o%s %{!shared:default-manifest.o%s} crtend.o%s\n\n')
  assert.throws(() => manifestSpecs(dump.replace('!shared', 'custom')), /endfile/)
  assert.throws(() => manifestSpecs(dump.replace(body, body + body)), /endfile/)
  assert.throws(() => manifestSpecs('unknown'), /endfile/)
})

async function fixture(t) {
  const previous = process.env.ANVIL_CCACHE
  delete process.env.ANVIL_CCACHE
  t.after(() => {
    if (previous === undefined) delete process.env.ANVIL_CCACHE
    else process.env.ANVIL_CCACHE = previous
  })
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'anvil-bundle-'))
  t.after(async () => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const original = process.resourcesPath
  process.resourcesPath = root
  t.after(() => {
    if (original === undefined) delete process.resourcesPath
    else process.resourcesPath = original
  })
  const runtime = path.join(root, 'runtime')
  const sizes = {}, versions = {}
  for (const [name, files] of Object.entries(layout)) {
    versions[name] = 'test version'
    for (const file of files) {
      const target = path.join(runtime, file)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, 'mock')
      sizes[file] = 4
    }
  }
  const manifest = path.join(runtime, 'toolchains.json')
  await fs.writeFile(manifest, JSON.stringify({ schema: 1, versions, sizes, paths: { gcc: '../../other.exe' } }))
  // Single bundle so the mock compiler inventory is shared with the runner.
  require('esbuild').buildSync({
    stdin: { contents: 'export * from "./runner"; export * from "./bundled-runtime"; export * from "./native-build";',
      resolveDir: path.resolve(__dirname, '../src/main'), loader: 'ts' },
    platform: 'node', format: 'cjs', external: ['electron'], bundle: true, outfile: path.join(root, 'test.cjs')
  })
  const real = Module._load
  Module._load = function (name, ...args) {
    if (name === 'electron') return { app: { isPackaged: true, getPath: () => root, getAppPath: () => path.resolve(__dirname, '..') } }
    return real.call(this, name, ...args)
  }
  try { return { root, runtime, manifest, host: require(path.join(root, 'test.cjs')) } }
  finally { Module._load = real }
}

test('installer verifies archives including cached copies', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anvil-checksum-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'archive')
  await fs.writeFile(file, 'abc')
  const hash = { sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }
  await verify(file, hash)
  await fs.writeFile(file, 'axc')
  await assert.rejects(verify(file, hash), /校验失败/)
  await assert.rejects(verify(file, { integrity: 'sha512-corrupt' }), /校验失败/)
})

const win = { skip: process.platform !== 'win32' }
test('manifest cannot supply commands, mismatched files disable only their dependants', win, async t => {
  const { host, runtime, manifest, root } = await fixture(t)
  const tools = await host.readBundle()
  assert.equal(Object.keys(tools).length, 7)
  assert.equal(tools.gcc.path, path.join(runtime, 'mingw64/bin/gcc.exe'))
  assert.equal(host.nativeTool(tools.gcc, 'gdb'), path.join(runtime, 'mingw64/bin/gdb.exe'))
  assert.equal(host.nativeTool({ ...tools.gcc, path: 'other.exe' }, 'runBridge'), undefined)
  const env = { CCACHE_REMOTE_STORAGE: 'invalid', ccache_prefix: 'untrusted', CCACHE_DIR: 'other' }
  const steps = host.nativeSteps(tools['g++'], 'a.cpp', 'UTF-8', 'run.o', 'a.exe', env)
  assert.equal(steps.length, 2)
  assert.deepEqual(Object.keys(steps[0].env).sort(), ['CCACHE_CONFIGPATH','CCACHE_DIR'])
  assert.equal(steps[0].env.CCACHE_DIR, path.join(root, 'build', 'ccache'))
  assert.equal(env.CCACHE_DIR, 'other')
  await fs.writeFile(path.join(runtime, 'jdk/bin/java.exe'), '')
  await fs.writeFile(path.join(runtime, 'bin/ccache.exe'), '')
  await fs.writeFile(path.join(runtime, 'native/debug-stdio.o'), 'invalid')
  const partial = await host.readBundle()
  assert.equal(partial.java, undefined)
  assert.equal(partial.kotlin, undefined)
  assert.equal(partial.python.path, tools.python.path)
  assert.equal(host.nativeSteps(partial['g++'], 'a.cpp', 'UTF-8', 'run.o', 'a.exe', env).length, 1)
  assert.equal(await host.stdioBridge(partial.gcc, 'debug', root), path.join(root, 'debug-stdio.c'))
  assert.equal(await host.stdioBridge(partial.gcc, 'run', root), path.join(runtime, 'native/run-stdio.o'))
  await fs.writeFile(path.join(runtime, layout.winLinker[0]), '')
  const noLinker = await host.readBundle()
  assert.equal(noLinker.gcc, undefined)
  assert.equal(noLinker['g++'], undefined)
  assert.equal(noLinker.node.path, tools.node.path)
  await fs.writeFile(manifest, '{malformed')
  assert.deepEqual(await host.readBundle(), {})
  assert.equal(host.nativeTool(tools.gcc, 'gdb'), undefined)
})

test('small C defaults to direct compilation, cache policy and PE options apply only to bundled tools', win, async t => {
  const { host } = await fixture(t)
  const tools = await host.readBundle()
  const build = compiler => host.nativeSteps(compiler, compiler.kind === 'gcc' ? 'a.c' : 'a.cpp', 'UTF-8', 'run.o', 'a.exe', {})
  const c = build(tools.gcc), cpp = build(tools['g++'])
  assert.equal(c.length, 1)
  assert.equal(cpp.length, 2)
  assert.ok(c[0].args.includes('-Wl,--no-insert-timestamp'))
  assert.ok(cpp[1].args.includes('-Wl,--no-insert-timestamp'))
  process.env.ANVIL_CCACHE = '0'
  assert.equal(build(tools['g++']).length, 1)
  process.env.ANVIL_CCACHE = '1'
  assert.equal(build(tools.gcc).length, 2)
  const external = build({ ...tools['g++'], path: 'host/clang++.exe' })
  assert.equal(external.length, 1)
  assert.ok(!external[0].args.includes('-Wl,--no-insert-timestamp'))
})

test('cache failure retries once, compiler and link errors never run stale code', win, async t => {
  const { host, root } = await fixture(t)
  const file = path.join(root, 'main.cpp')
  await fs.writeFile(file, 'int main(){}')
  await fs.mkdir(path.join(root, '.git'))
  const calls = []
  let mode
  t.mock.method(cp, 'spawn', (cmd, args) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() })
    const step = cmd.endsWith('ccache.exe') ? 'cache' : cmd.endsWith('program.exe') ? 'run' : args.includes('-c') ? 'compile' : 'link'
    calls.push(step)
    process.nextTick(() => {
      if (step === 'cache' && mode === 'spawn') {
        child.emit('error', new Error('ENOENT')); child.emit('close', -1); return
      }
      if (step === 'cache' && mode === 'cache') {
        child.stderr.write('ccache: error: read-only cache\n'); child.emit('close', 1); return
      }
      if ((step === 'cache' && mode === 'syntax') || (step === 'link' && mode === 'link')) {
        child.stderr.write('main.cpp:1:1: error: bad source\n'); child.emit('close', 1); return
      }
      child.emit('close', 0)
    })
    return child
  })
  for (mode of ['cache', 'spawn', 'syntax', 'link']) {
    calls.length = 0
    const events = []
    const exit = Promise.withResolvers()
    const result = await host.startRun(file, event => {
      events.push(event)
      if ('code' in event) exit.resolve(event)
    }, () => assert.fail('unavailable'))
    assert.ok(result.compiler)
    const end = await exit.promise
    assert.equal(events.filter(e => 'code' in e).length, 1)
    assert.deepEqual(calls, mode === 'syntax' ? ['cache'] : mode === 'link' ? ['cache','link'] : ['cache','compile','link','run'])
    assert.equal(end.code, calls.includes('run') ? 0 : 1)
  }
})
