// Compare an installer built locally by this project with its win-unpacked tree.
// Leave a new destination for live tests, or use --stream when disk space is tight.
// Neither path runs NSIS or launches programs from an unverified payload.
const fs = require('node:fs')
const path = require('node:path')
const cp = require('node:child_process')
const { createHash } = require('node:crypto')
const assert = require('node:assert/strict')
const { version } = require('../package.json')
const layout = require('../src/shared/runtime-layout.json')

if (process.argv.length !== 4) throw Error('Usage: node tests/installer-payload.cjs <build directory> <new destination|--stream>')
const build = path.resolve(process.argv[2])
const streaming = process.argv[3] === '--stream'
const installer = path.join(build, 'Alcor-Setup-' + version + '-win-x64.exe')
const original = fs.realpathSync(path.join(build, 'win-unpacked'))
const destination = streaming ? original : path.resolve(process.argv[3])
const buffer = Buffer.allocUnsafe(512 * 1024)
const seven = require('7zip-bin').path7za
const options = { windowsHide: true, timeout: 600000, encoding: 'utf8' }

function sha256(file) {
  const hash = createHash('sha256')
  const fd = fs.openSync(file, 'r')
  try {
    let size
    while ((size = fs.readSync(fd, buffer))) hash.update(buffer.subarray(0, size))
    return hash.digest('hex')
  } finally { fs.closeSync(fd) }
}

function compare(a, b, pending) {
  const digest = createHash('sha256')
  let files = 0, bytes = 0
  function walk(parent) {
    const list = root => fs.readdirSync(path.join(root, parent)).sort()
    const names = list(a)
    if (!pending) assert.deepEqual(list(b), names, 'Different entries in ' + (parent || '.'))
    for (const name of names) {
      const rel = parent ? parent + '/' + name : name
      const from = path.join(a, rel), to = path.join(b, rel)
      const left = fs.lstatSync(from), right = pending ? left : fs.lstatSync(to)
      if (left.isDirectory() && right.isDirectory()) {
        walk(rel)
        continue
      }
      assert.ok(left.isFile() && right.isFile(), 'Unexpected link or file type ' + rel)
      assert.equal(right.size, left.size, rel)
      const expected = sha256(from)
      if (pending) pending.set(rel, { size: left.size, expected })
      else assert.equal(sha256(to), expected, rel)
      digest.update(rel + '\0' + expected + '\n')
      bytes += left.size
      if (++files % 5000 === 0) console.log('checked', files, 'files')
    }
  }
  walk('')
  return { files, bytes, digest: digest.digest('hex') }
}

function unpack() {
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  const relative = path.relative(original, fs.realpathSync(path.dirname(destination)))
  assert.ok(path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep), 'Destination must be outside win-unpacked')
  fs.mkdirSync(destination) // Refuse to merge with an existing directory.
  // 7-Zip may report a tail because the 7z payload is embedded in the installer.
  const log = cp.execFileSync(seven, ['x', '-mmt1', '-y', '-o' + destination, installer], options)
  assert.match(log, /Everything is Ok/)
}

// 7za -so concatenates files in archive order. Split by the uncompressed sizes,
// validating the names against the build tree before consuming the binary stream.
async function compareStream(pending) {
  const list = cp.execFileSync(seven, ['l', '-slt', '-sccUTF-8', installer], { ...options, maxBuffer: 32 * 1024 * 1024 })
  const order = []
  for (const entry of list.replace(/\r/g, '').split('----------\n').pop().split('\n\n')) {
    const rel = entry.match(/^Path = (.+)$/m)?.[1].replaceAll('\\', '/')
    if (!rel || /^Attributes = D/m.test(entry)) continue
    const file = pending.get(rel)
    assert.ok(file && pending.delete(rel), 'Extra or duplicate file ' + rel)
    assert.equal(Number(entry.match(/^Size = (\d+)$/m)?.[1]), file.size, rel)
    if (file.size) order.push({ ...file, rel })
  }
  assert.equal(pending.size, 0, 'Archive is missing files')
  const proc = cp.spawn(seven, ['x', '-so', '-mmt1', '-y', installer],
    { windowsHide: true, timeout: options.timeout, stdio: ['ignore', 'pipe', 'inherit'] })
  const exit = new Promise(resolve => {
    proc.once('error', resolve)
    proc.once('close', resolve)
  })
  let index = 0, offset = 0, hash = createHash('sha256')
  try {
    for await (const chunk of proc.stdout) {
      let pos = 0
      while (pos < chunk.length) {
        const file = order[index]
        assert.ok(file, 'Unexpected archive data')
        const take = Math.min(chunk.length - pos, file.size - offset)
        hash.update(chunk.subarray(pos, pos + take))
        pos += take
        offset += take
        if (offset === file.size) {
          assert.equal(hash.digest('hex'), file.expected, file.rel)
          hash = createHash('sha256')
          offset = 0
          if (++index % 5000 === 0) console.log('matched', index, 'non-empty files')
        }
      }
    }
    assert.equal(await exit, 0)
    assert.equal(index, order.length, 'Truncated archive')
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill()
  }
}

async function main() {
  const installerHash = sha256(installer)
  const pending = streaming ? new Map() : null
  if (!streaming) unpack()
  const result = compare(original, destination, pending)
  if (pending) await compareStream(pending)
  const runtime = path.join(destination, 'resources', 'runtime')
  const manifest = JSON.parse(fs.readFileSync(path.join(runtime, 'toolchains.json'), 'utf8'))
  assert.equal(manifest.schema, 1)
  assert.equal(sha256(path.join(runtime, 'sources.json')), sha256(path.join(__dirname, '../packaging/toolchains.lock.json')))
  for (const file of new Set(Object.values(layout).flat())) {
    const size = fs.statSync(path.join(runtime, file)).size
    assert.ok(size > 0 && size === manifest.sizes[file], file)
  }
  assert.ok(fs.statSync(path.join(destination, 'Alcor.exe')).size > 0)
  const asar = sha256(path.join(destination, 'resources/app.asar'))
  console.log(JSON.stringify({ ...result, asar, installerHash }))
}

main().catch(error => { console.error(error); process.exitCode = 1 })
