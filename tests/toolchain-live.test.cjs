// 使用本机真实工具链和临时源码；不下载依赖，不修改用户项目。
const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const Module = require('node:module')
const esbuild = require('esbuild')
const root = require('node:fs').mkdtempSync(path.join(os.tmpdir(), 'anvil-toolchains-'))
esbuild.buildSync({ entryPoints: ['runner', 'toolchains', 'term-host', 'output-buffer', 'debug-host'].map(name => path.join(__dirname, '../src/main', name + '.ts')),
  outdir: root, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent' })
const packaged = process.env.ANVIL_TEST_RESOURCES
if (packaged) {
  delete process.env.ANVIL_CCACHE
  process.resourcesPath = path.resolve(packaged)
  process.env.PATH = [path.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot].join(';')
  for (const name of ['JAVA_HOME', 'KOTLIN_HOME', 'PYTHONHOME', 'VIRTUAL_ENV', 'PYTHONPATH', 'NODE_PATH']) delete process.env[name]
}
const originalLoad = Module._load
Module._load = function (name, ...args) { return name === 'electron' ? { app: { isPackaged: !!packaged, getPath: () => root, getAppPath: () => path.resolve(__dirname, '..') } } : originalLoad.call(this, name, ...args) }
const runner = require(path.join(root, 'runner.js'))
const debuggerHost = require(path.join(root, 'debug-host.js'))
const tools = require(path.join(root, 'toolchains.js'))
const terminal = require(path.join(root, 'term-host.js'))
const { OutputBuffer } = require(path.join(root, 'output-buffer.js'))
Module._load = originalLoad
after(async () => {
  runner.shutdownAll(); terminal.shutdownAll(); tools.shutdownToolchains()
  const target = path.resolve(root)
  assert.equal(path.dirname(target), path.resolve(os.tmpdir()))
  assert.ok(path.basename(target).startsWith('anvil-toolchains-'))
  await fs.rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

async function project(name) {
  const dir = path.join(root, name)
  await fs.mkdir(path.join(dir, '.git'), { recursive: true })
  return dir
}

test('GDB reads RGB input from the IDE console, steps past cin and reports variables', {skip:process.platform !== 'win32'}, async () => {
  const dir = await project('中文调试')
  const file = path.join(dir,'rgb.cpp')
  const source = [
    '#include <iostream>', '#include <windows.h>', 'int main() {',
    '  if (IsWindowVisible(GetConsoleWindow()) || GetFileType(GetStdHandle(STD_INPUT_HANDLE))!=FILE_TYPE_PIPE) return 10;',
    '  int r=-1, g=-1, b=-1;',
    '  std::cout << "RGB: "; std::cerr << "输入";',
    '  std::cin >> r >> g >> b;',
    '  std::cout << r << g << b << std::endl;',
    '  return 0;', '}'
  ]
  await fs.writeFile(file,source.join('\n'))
  const line = source.findIndex(s=>s.includes('std::cin'))+1
  const events = []
  let output = ''
  const id = debuggerHost.start(file,[line],state=>events.push(state),(_id,text)=>{output+=text})
  const waitFor = async phase => {
    const deadline = Date.now()+25000
    while (Date.now()<deadline) {
      const state=events.shift()
      if (!state) { await delay(30); continue }
      if (state.phase===phase) return state
      assert.ok(!['ended','error'].includes(state.phase),JSON.stringify(state))
    }
    assert.fail('调试超时 '+phase)
  }
  try {
    assert.equal((await waitFor('paused')).location.line,line)
    const before=await debuggerHost.changeWatch(id,'add','r + g')
    assert.equal(before[0].value,'-2',JSON.stringify(before))
    assert.equal((await debuggerHost.changeWatch(id,'add','r + g')).length,1)
    await assert.rejects(debuggerHost.changeWatch(id,'add','r++'),/只读/)
    const invalid=await debuggerHost.changeWatch(id,'add','not_in_scope')
    assert.ok(invalid[1].error)
    await debuggerHost.act(id,'next')
    await assert.rejects(debuggerHost.changeWatch(id,'add','b'),/暂停/)
    assert.equal(await debuggerHost.input(id+1,'9 9 9'),false)
    assert.equal(await debuggerHost.input(id,'1 2 0'),true)
    const next=await waitFor('paused')
    assert.equal(next.location.line,line+1)
    assert.equal(next.watches[0].value,'3')
    assert.ok(next.watches[1].error)
    assert.equal((await debuggerHost.changeWatch(id,'remove','not_in_scope')).length,1)
    const values=Object.fromEntries(next.variables.map(v=>[v.name,v.value]))
    assert.deepEqual([values.r,values.g,values.b],['1','2','0'])
    await debuggerHost.act(id,'continue')
    assert.equal((await waitFor('ended')).message,'程序执行结束')
    assert.match(output,/RGB: 输入/)
    assert.match(output,/120/)
    assert.equal(await debuggerHost.input(id,'late'),false)
  } finally { debuggerHost.stop(id) }
})
test('C debug console accepts separate lines and stops while scanf waits for more',async () => {
  const dir=await project('交互 C')
  const file=path.join(dir,'input.c')
  await fs.writeFile(file,'#include <stdio.h>\nint main(void){ int a,b,c; printf("数字?"); if(scanf("%d %d",&a,&b)!=2) return 1; fprintf(stderr,"合计%d",a+b); return scanf("%d",&c)!=1; }\n')
  let output='', state
  const wait=async predicate=>{
    const end=Date.now()+25000
    while(!predicate()) {
      if(state?.phase==='error'||Date.now()>end) throw Error(JSON.stringify({state,output}))
      await delay(25)
    }
  }
  const id=debuggerHost.start(file,[],s=>{state=s},(_id,text)=>{output+=text})
  try {
    await wait(()=>state?.phase==='paused')
    await debuggerHost.act(id,'continue')
    await wait(()=>output.includes('数字?'))
    assert.equal(await debuggerHost.input(id,'1'),true)
    assert.equal(await debuggerHost.input(id,'2'),true)
    await wait(()=>output.includes('合计3'))
    debuggerHost.stop(id)
    await wait(()=>state?.phase==='ended')
    assert.equal(state.message,'已停止调试')
  } finally { debuggerHost.stop(id) }
})

async function run(file, prompt, input, sample) {
  const events = []
  let sid, supplied = false, resolveExit, rejectExit
  const completed = new Promise((resolve, reject) => { resolveExit = resolve; rejectExit = reject })
  const timer = setTimeout(() => { if (sid) runner.killRun(sid); rejectExit(new Error('run timeout: ' + JSON.stringify(events))) }, 45000)
  try {
    const started = await runner.startRun(file, event => {
      events.push(event)
      if ('code' in event) resolveExit(event)
      if (prompt && !supplied && events.filter(e => e.stream === 'stdout').map(e => e.text).join('').includes(prompt)) {
        supplied = true
        assert.equal(runner.sendInput(sid, input), true)
      }
    }, need => { throw new Error('Missing toolchain: ' + need) }, sample)
    sid = started.sid
    assert.ok(started.compiler, started.reason)
    const exit = await completed
    assert.equal(events.filter(event => 'code' in event).length, 1)
    assert.ok(!runner.activeSessions().includes(sid))
    if (prompt) assert.ok(supplied, 'prompt must arrive before providing input')
    return { exit, started, out: events.filter(e => e.stream === 'stdout').map(e => e.text).join(''),
      err: events.filter(e => e.stream === 'stderr').map(e => e.text).join('') }
  } finally { clearTimeout(timer) }
}

test('verification compares only stdout, closes stdin, and reports failures before the next run', async () => {
  const file = path.join(await project('验证运行'), 'verify.js')
  const check = async (source, input, expected) => {
    await fs.writeFile(file, source)
    return (await run(file, null, null, { input, expected })).exit.verdict
  }
  const echo = 'process.stderr.write("notice");process.stdin.pipe(process.stdout)'
  assert.equal((await check(echo, '甲\r\n乙\n', '甲\n乙')).passed, true)
  assert.equal((await check(echo, '\n', '')).passed, false)
  const mismatch = await check(echo, '甲\n乙 ', '甲\n乙')
  assert.equal(mismatch.passed, false)
  assert.match(mismatch.message, /第 2 行不同/)
  assert.equal((await check('process.exit(7)', '', '')).passed, false)
  assert.match((await check('process.stdout.write("x".repeat(200000))', '', '')).message, /超过/)
  assert.match((await check('setInterval(()=>{},1000)', '', '')).message, /15 秒/)
  assert.equal((await check(echo, '', '')).passed, true)
})

test('discovers all seven configured language toolchains', async t => {
  const probes = []
  if (packaged) t.mock.method(require('node:child_process'), 'spawn', (...args) => {
    probes.push(path.basename(args[0]))
    return spawn(...args)
  })
  const start = performance.now()
  const found = await runner.detectCompilers(true)
  for (const kind of ['python', 'gcc', 'g++', 'java', 'node', 'typescript', 'kotlin']) assert.ok(found.some(tool => tool.kind === kind), `missing ${kind}`)
  assert.ok(found.find(tool => tool.kind === 'java').runtimePath)
  if (packaged) {
    for (const tool of found) {
      assert.ok(tool.path.startsWith(path.join(process.resourcesPath, 'runtime') + path.sep), tool.path)
      if (tool.runtimePath) assert.ok(tool.runtimePath.startsWith(path.join(process.resourcesPath, 'runtime') + path.sep))
    }
    assert.deepEqual(probes, [], 'version discovery must not launch compilers or a JVM')
    t.diagnostic('packaged tool discovery ' + (performance.now() - start).toFixed(1) + ' ms')
  }
})

test('real C17 accepts input after an unbuffered Chinese prompt; warnings survive successful compilation', async () => {
  const dir = await project('中文 C project')
  const file = path.join(dir, 'hello.c')
  await fs.writeFile(file, '#include <stdio.h>\nint main(void) { int unused = 1; int n; printf("请输入数字:"); if (scanf("%d", &n) != 1) return 2; printf("结果=%d\\n", n*2); return 0; }\n')
  const result = await run(file, '请输入数字:', '21')
  assert.equal(result.exit.code, 0, result.err)
  assert.match(result.out, /结果=42/)
  assert.match(result.err, /warning:/)
})

test('real C++17 supports modern syntax, input, spaces and Unicode output', async () => {
  const dir = await project('中文 CPP project')
  const file = path.join(dir, 'main.cpp')
  await fs.writeFile(file, '#include <iostream>\n#include <utility>\nint main(){ auto [a,b]=std::pair{20,22}; int n; std::cout << "输入:"; std::cin >> n; std::cout << "答案=" << a+b+n << "\\n"; }\n')
  const result = await run(file, '输入:', '1')
  assert.equal(result.exit.code, 0, result.err)
  assert.match(result.out, /答案=43/)
})

test('packaged GCC preserves Chinese GBK source bytes and handles a warm rerun', { skip: !packaged }, async () => {
  const dir = await project('GBK 源码')
  const file = path.join(dir, '原样.c')
  const source = Buffer.concat([Buffer.from('#include <stdio.h>\nint main(void){puts("'), Buffer.from([0xd6,0xd0,0xce,0xc4]), Buffer.from('");}\n')])
  await fs.writeFile(file, source)
  for (let i = 0; i < 2; i++) {
    const result = await run(file, null, null, { input: '', expected: '中文' })
    assert.ok(result.exit.verdict.passed, JSON.stringify(result))
  }
  assert.deepEqual(await fs.readFile(file), source)
})

test('bundled C++ cache tracks changed, removed and newly visible headers', { skip: !packaged }, async t => {
  const dir = await project('中文 头文件')
  const file = path.join(dir, 'main.cpp')
  const header = path.join(dir, 'dynamic.hpp')
  const source = '#include <iostream>\n#if __has_include("dynamic.hpp")\n#include "dynamic.hpp"\n#else\n#define VALUE 10\n#endif\nint main(){std::cout<<VALUE<<std::endl;}\n'
  await fs.writeFile(file, source)
  const calls = []
  t.mock.method(require('node:child_process'), 'spawn', (cmd, args, options) => {
    if (path.basename(cmd) === 'ccache.exe') {
      calls.push(options.env.CCACHE_DIR)
      assert.equal(options.env.CCACHE_DIR, path.join(root, 'build', 'ccache'))
      assert.equal(options.env.CCACHE_REMOTE_STORAGE, undefined)
    }
    return spawn(cmd, args, options)
  })
  const times = []
  const check = async expected => {
    const start = performance.now()
    const result = await run(file, null, null, { input: '', expected })
    times.push(Math.round(performance.now() - start))
    assert.equal(result.exit.verdict?.passed, true, JSON.stringify(result))
    assert.doesNotMatch(result.err, /缓存不可用/)
  }
  await check('10'); await check('10')
  await fs.writeFile(header, '#define VALUE 11\n')
  await check('11')
  await fs.writeFile(header, '#define VALUE 12\n')
  await check('12'); await check('12')
  await fs.unlink(header)
  await check('10')
  await fs.writeFile(file, source.replace('VALUE 10', 'VALUE 13'))
  await check('13')
  assert.equal(calls.length, 7)
  const stats = require('node:child_process').execFileSync(path.join(process.resourcesPath, 'runtime/bin/ccache.exe'),
    ['-d', calls[0], '--print-stats'], { encoding: 'utf8', windowsHide: true })
  assert.ok(Number(stats.match(/^preprocessed_cache_hit\s+(\d+)/m)?.[1]) >= 2, stats)
  t.diagnostic('C++ compile + execute ms ' + times.join(', '))
})

// Opt-in comparison on the same packaged GCC, source, C++ options and machine.
// Avoid a timing threshold: other applications and the Windows scanner affect wall time.
if (process.env.ANVIL_BENCH_NATIVE === '1') test('native cache benchmark', async t => {
  assert.ok(packaged, 'Set ANVIL_TEST_RESOURCES to the packaged resources directory')
  const sample = process.env.ANVIL_BENCH_SAMPLE || 'cpp'
  const sources = {
    c: '#include <stdio.h>\nint main(void){int r,g,b; if(scanf("%d%d%d",&r,&g,&b)!=3)return 2; printf("%d\\n",(30*r+59*g+11*b)/100);}\n',
    cpp: '#include <iostream>\nint main(){int r,g,b; std::cin>>r>>g>>b; std::cout<<(30*r+59*g+11*b)/100<<std::endl;}\n',
    stl: ['#include <iostream>', '#include <vector>', '#include <map>', '#include <algorithm>', '#include <numeric>',
      'int main(){std::vector<int> values(3); for(auto& x:values)std::cin>>x; std::sort(values.begin(),values.end());',
      'std::map<int,int> weights={{0,30},{1,59},{2,11}}; int k=0; std::cout<<std::accumulate(values.begin(),values.end(),0,',
      '[&](int sum,int v){return sum+v*weights.at(k++);})/100<<std::endl;}'].join('\n')
  }
  assert.ok(Object.hasOwn(sources, sample))
  const file = path.join(await project('基准 ' + sample), sample === 'c' ? 'rgb.c' : 'rgb.cpp')
  await fs.writeFile(file, sources[sample])
  const saved = process.env.ANVIL_CCACHE
  const times = { direct: [], cached: [] }
  const tools = await runner.detectCompilers(true)
  assert.ok(tools.find(tool => tool.kind === (sample === 'c' ? 'gcc' : 'g++'))?.path.startsWith(path.join(process.resourcesPath, 'runtime') + path.sep))
  let uses = 0
  const phases = []
  t.mock.method(require('node:child_process'), 'spawn', (cmd, ...args) => {
    if (path.basename(cmd) === 'ccache.exe') uses++
    const start = performance.now()
    const child = spawn(cmd, ...args)
    child.once('close', () => phases.push(path.basename(cmd) + '=' + Math.round(performance.now() - start)))
    return child
  })
  try {
    for (let i = 0; i < 6; i++) {
      for (const mode of i % 2 ? ['cached', 'direct'] : ['direct', 'cached']) {
        process.env.ANVIL_CCACHE = mode === 'direct' ? '0' : '1'
        const start = performance.now()
        const result = await run(file, null, null, { input: '10 20 30\n', expected: '18' })
        times[mode].push(Math.round(performance.now() - start))
        t.diagnostic(mode + ' ' + i + ' time per process (ms) ' + phases.splice(0).join(' '))
        assert.equal(result.exit.verdict?.passed, true, JSON.stringify(result))
        assert.doesNotMatch(result.err, /缓存不可用/)
      }
    }
    assert.equal(uses, 6)
    for (const [mode, samples] of Object.entries(times)) {
      const median = samples.slice(1).sort((a,b) => a-b)[2]
      t.diagnostic(mode + ' compile + run (ms) ' + samples.join(', ') + ' | median excluding first ' + median)
    }
  } finally {
    if (saved === undefined) delete process.env.ANVIL_CCACHE
    else process.env.ANVIL_CCACHE = saved
  }
})

test('real Java compiles a package and dependent source with the matched JDK', async () => {
  const dir = await project('中文 Java project')
  await fs.mkdir(path.join(dir, 'demo'))
  const file = path.join(dir, 'demo/Main.java')
  await fs.writeFile(path.join(dir, 'demo/Helper.java'), 'package demo; public class Helper { public static int answer() { return 42; } }')
  await fs.writeFile(file, 'package demo; import java.util.Scanner; public class Main { public static void main(String[] args) { System.out.print("输入姓名:"); String name = new Scanner(System.in, "UTF-8").nextLine(); System.out.println("你好" + name + Helper.answer()); } }')
  const result = await run(file, '输入姓名:', '同学')
  assert.equal(result.exit.code, 0, result.err)
  assert.match(result.out, /你好同学42/)
  assert.equal(result.started.compiler.kind, 'java')
})

test('Kotlin JVM application and script support Unicode paths and standard input', async () => {
  const dir = await project('中文 Kotlin project')
  const file = path.join(dir, '示例.kt')
  await fs.writeFile(file, 'package sample\nfun main() { println("输入名字:"); println("你好" + readln()) }')
  const app = await run(file, '输入名字:', '同学')
  assert.equal(app.exit.code, 0, app.err)
  assert.match(app.out, /你好同学/)
  const script = path.join(dir, '示例.kts')
  await fs.writeFile(script, 'println("脚本=" + (40 + 2))')
  const result = await run(script)
  assert.equal(result.exit.code, 0, result.err)
  assert.match(result.out, /脚本=42/)
})

test('Node runs JavaScript in both module systems with project-local imports', async () => {
  const dir = await project('中文 JS project')
  await fs.writeFile(path.join(dir, 'package.json'), '{"type":"module"}')
  for (const [name, source] of Object.entries({
    'helper.cjs': 'module.exports = 41',
    'main.js': 'import n from "./helper.cjs"; console.log("答案=" + (n + 1))',
    'main.mjs': 'import "./main.js"',
    'main.cjs': 'console.log("答案=" + (require("./helper.cjs") + 1))'
  })) await fs.writeFile(path.join(dir, name), source)
  for (const name of ['main.js', 'main.mjs', 'main.cjs']) {
    const result = await run(path.join(dir, name))
    assert.equal(result.exit.code, 0, result.err)
    assert.match(result.out, /答案=42/)
  }
})

test('TypeScript resolves project imports, tsconfig paths, enums and TSX', async () => {
  const dir = await project('中文 TS project')
  await fs.writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
    paths: { '@lib': ['./helper.ts'] }, jsxFactory: 'element'
  } }))
  await fs.writeFile(path.join(dir, 'helper.ts'), 'export enum Value { Answer = 42 }')
  for (const name of ['main.ts', 'main.mts', 'main.cts', 'main.tsx']) {
    const file = path.join(dir, name)
    const expression = name.endsWith('tsx') ? 'function element(tag: string) { return tag }; console.log(<hello />);' : ''
    await fs.writeFile(file, 'import { Value } from "@lib"; console.log("答案=" + Value.Answer);' + expression)
    const result = await run(file)
    assert.equal(result.exit.code, 0, result.err)
    assert.match(result.out, /答案=42/)
    if (name.endsWith('tsx')) assert.match(result.out, /hello/)
  }
})

test('real Python selects the project venv and streams interactive UTF-8', async () => {
  const dir = await project('中文 Python project')
  const python = (await tools.detectCompilers()).find(tool => tool.kind === 'python').path
  await new Promise((resolve, reject) => {
    const child = spawn(python, ['-m', 'venv', '--without-pip', path.join(dir, '.venv')], { windowsHide: true })
    let stderr = ''
    child.stderr.on('data', data => { stderr += data })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve() : reject(new Error(stderr)))
  })
  const file = path.join(dir, 'main.py')
  await fs.writeFile(file, 'import sys\nprint(sys.executable)\nname = input("输入名字:")\nprint("你好" + name)\n')
  const result = await run(file, '输入名字:', '小明')
  assert.equal(result.exit.code, 0, result.err)
  assert.match(result.out, /你好小明/)
  assert.ok(result.started.compiler.path.includes(path.join('.venv', 'Scripts')))
  const env = await tools.toolEnvironment(dir)
  assert.equal(env.VIRTUAL_ENV, path.join(dir, '.venv'))
  assert.equal(env.PATH.split(path.delimiter)[0], path.dirname(result.started.compiler.path))
})

test('compile failures never run and Python failures retain traceback plus clickable location', async () => {
  const dir = await project('failure cases')
  const c = path.join(dir, 'bad.c')
  await fs.writeFile(c, 'int main(void) { syntax broken }')
  const bad = await run(c)
  assert.notEqual(bad.exit.code, 0)
  assert.match(bad.err, /bad\.c:\d+:\d+:.*error:/)
  assert.doesNotMatch(bad.out, /开始运行/)
  const python = path.join(dir, 'bad.py')
  await fs.writeFile(python, 'raise ValueError("测试异常")')
  const failed = await run(python)
  assert.notEqual(failed.exit.code, 0)
  assert.match(failed.err, /Traceback/)
  assert.match(failed.err, /bad\.py:1:1: error:/)
})

test('real terminal exposes Kotlin, Node, TypeScript, Java and GCC', async () => {
  const dir = await project('terminal workspace')
  let output = ''
  terminal.bindWindow({ isDestroyed: () => false, webContents: { send: (_channel, event) => { output += event.data } } })
  const session = await terminal.startTerm(dir)
  try {
    assert.equal(terminal.writeTerm(session.sid, 'javac -version\r\ngcc --version\r\nnode --version\r\ntsc --version\r\ntsx --version\r\nkotlinc -version\r\necho ANVIL_TERMINAL_DONE\r\n'), true)
    const end = Date.now() + 30000
    while (Date.now() < end && !output.includes('ANVIL_TERMINAL_DONE')) await delay(30)
    assert.ok(output.includes('ANVIL_TERMINAL_DONE'), output)
    assert.match(output, /kotlinc-jvm \d/)
    assert.match(output, /tsx v?\d/)
    assert.match(output, /Version \d+\.\d+/i)
    assert.match(output, /javac \d/)
    assert.match(output, /gcc.*\d/s)
  } finally { terminal.killTerm(session.sid); terminal.bindWindow(null) }
  assert.equal(terminal.termAlive(session.sid), false)
})

test('standalone gcc and g++ link an executable when the manifest path contains spaces', { skip: !packaged }, async () => {
  const dir = await project('终端链接 Anvil IDE')
  const manifest = require('../src/shared/runtime-layout.json').winLinker[1]
  await fs.copyFile(path.join(process.resourcesPath, 'runtime', manifest), path.join(dir, 'default-manifest.o'))
  // Send the quoted path through the same stdin pipe as the IDE. Passing a quoted
  // command as a cmd /c argument via execFile adds a second layer of escaping.
  let output = ''
  const session = await terminal.startTerm(dir)
  terminal.bindWindow({ isDestroyed: () => false, webContents: { send: (_channel, event) => {
    if (event.sid === session.sid) output += event.data
  } } })
  try {
    for (const [compiler, suffix] of [['gcc','c'], ['g++','cpp']]) {
      await fs.writeFile(path.join(dir, 'prog.' + suffix), '#include <stdio.h>\nint main(void){puts("sample-' + suffix + '-ok");return 0;}\n')
      output = ''
      const prefix = compiler + ' -B"%CD%/" '
      const exe = 'probe-' + suffix + '.exe'
      const commands = [prefix + '-print-file-name=default-manifest.o',
        prefix + 'prog.' + suffix + ' -o ' + exe + ' && ' + exe + ' && objdump -h ' + exe,
        'echo ANVIL_LINK_DONE_' + suffix, '']
      assert.ok(terminal.writeTerm(session.sid, commands.join('\r\n')))
      const end = Date.now() + 30000
      while (Date.now() < end && !output.includes('ANVIL_LINK_DONE_' + suffix)) await delay(30)
      assert.ok(output.includes('ANVIL_LINK_DONE_' + suffix), output)
      assert.ok(output.includes('Anvil IDE/default-manifest.o'), output)
      assert.ok(output.includes('sample-' + suffix + '-ok'), output)
      assert.match(output, /\s\.rsrc\s/)
    }
  } finally { terminal.killTerm(session.sid); terminal.bindWindow(null) }
})

test('standalone tsc emits runnable JS and npm and pip work without host tools', { skip: !packaged }, async () => {
  const dir = await project('命令行 编译')
  const env = { ...await tools.toolEnvironment(dir), npm_config_offline: 'true', npm_config_update_notifier: 'false', npm_config_cache: path.join(dir, 'npm-cache') }
  const execute = require('node:util').promisify(require('node:child_process').execFile)
  const command = text => execute(process.env.ComSpec, ['/d', '/q', '/c', text], { cwd: dir, env, windowsHide: true, timeout: 30000 })
  await fs.writeFile(path.join(dir, 'main.ts'), 'const answer: number = 42; console.log(answer)\n')
  await command('tsc main.ts --strict --target ES2022 --module commonjs --outDir build')
  assert.equal((await command('node build/main.js')).stdout.trim(), '42')
  assert.match((await command('npm --version')).stdout, /\d+\.\d+\.\d+/)
  assert.match((await command('pip --version')).stdout, /pip \d+/)
  await fs.writeFile(path.join(dir, 'main.ts'), 'const x: number = "bad"\n')
  await assert.rejects(command('tsc main.ts --noEmit --strict'), error => /TS2322/.test(error.stdout))
})

test('output batching preserves order and flushes the last partial line', () => {
  const received = []
  const buffer = new OutputBuffer((stream, text) => received.push({ stream, text }))
  for (let i = 0; i < 1000; i++) buffer.write('stdout', '中')
  buffer.write('stderr', 'error')
  buffer.write('stdout', 'end')
  buffer.flush()
  assert.deepEqual(received, [{ stream: 'stdout', text: '中'.repeat(1000) }, { stream: 'stderr', text: 'error' }, { stream: 'stdout', text: 'end' }])
  received.length = 0
  const large = 'x'.repeat(32767) + '😀' + 'y'.repeat(40000)
  buffer.write('stdout', large)
  buffer.flush()
  assert.equal(received.map(item => item.text).join(''), large)
  for (const item of received) {
    assert.ok(item.text.length <= 32768)
    assert.ok(!/[\uD800-\uDBFF]$/.test(item.text))
  }
})

test('concurrent compilations use isolated artifacts and leave the source unchanged', async () => {
  const dir = await project('concurrent C runs')
  const file = path.join(dir, 'same.c')
  const source = '#include <stdio.h>\nint main(void){ puts("parallel-ok"); return 0; }'
  await fs.writeFile(file, source)
  const results = await Promise.all([run(file), run(file)])
  for (const result of results) { assert.equal(result.exit.code, 0, result.err); assert.match(result.out, /parallel-ok/) }
  assert.notEqual(results[0].started.sid, results[1].started.sid)
  assert.equal(await fs.readFile(file, 'utf8'), source)
  let entries = []
  for (let i = 0; i < 100; i++) {
    entries = await fs.readdir(path.join(dir, '.anvilide'))
    if (!entries.length) break
    await delay(20)
  }
  assert.deepEqual(entries, [])
})

test('Java diagnostics have clickable locations and compilation has a deadline', async () => {
  const dir = await project('diagnostics and timeout')
  const java = path.join(dir, 'Broken.java')
  await fs.writeFile(java, 'public class Broken { public static void main(String[] args) { invalid statement; } }')
  const result = await run(java)
  assert.notEqual(result.exit.code, 0)
  assert.match(result.err, /Broken\.java:1:1: error:/)
  const c = path.join(dir, 'slow.c')
  await fs.writeFile(c, 'int main(void){ return 0; }')
  const before = process.env.ANVIL_COMPILE_TIMEOUT_MS
  try {
    process.env.ANVIL_COMPILE_TIMEOUT_MS = '1'
    const timed = await run(c)
    assert.equal(timed.exit.signal, 'TIMEOUT')
    assert.match(timed.err, /编译超时/)
    assert.doesNotMatch(timed.out, /开始运行/)
  } finally {
    if (before === undefined) delete process.env.ANVIL_COMPILE_TIMEOUT_MS
    else process.env.ANVIL_COMPILE_TIMEOUT_MS = before
  }
})
