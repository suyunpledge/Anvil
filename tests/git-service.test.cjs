require('tsx/cjs')
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { gitStatus, gitInit, gitStage } = require('../src/main/git-service.ts')

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'alcor git 中文-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

test('a failed Git probe is not an invitation to initialize a repository', async t => {
  const dir = await fixture(t)
  const empty = await gitStatus(dir)
  assert.equal(empty.available, true)
  assert.equal(empty.isRepo, false)
  assert.equal(empty.error, undefined)
  await fs.writeFile(path.join(dir, '.git'), 'invalid gitfile\n')
  assert.ok((await gitStatus(dir)).error)
})

test('a new repository can stage just one literal filename', async t => {
  const dir = await fixture(t)
  await gitInit(dir)
  for (const file of ['item[1].cpp', 'item1.cpp']) await fs.writeFile(path.join(dir, file), 'int x;')
  await gitStage(dir, 'item[1].cpp')
  const status = await gitStatus(dir)
  assert.equal(status.isRepo, true)
  assert.equal(status.error, undefined)
  assert.deepEqual(status.changes.filter(item => item.staged).map(item => item.path), ['item[1].cpp'])
  assert.equal(status.changes.find(item => item.path === 'item1.cpp').untracked, true)
})
