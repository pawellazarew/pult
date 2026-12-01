import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectClient } from '../../dist/cli/client.js'
import { layout } from '../../dist/core/paths.js'
import { readCompleteJsonl } from './support/complete-jsonl.mjs'

const scratch = realpathSync(mkdtempSync('/tmp/r3-worktree-'))
const home = join(scratch, 'home'), source = join(scratch, 'repo'), cwd = join(source, 'sub')
const fixtures = fileURLToPath(new URL('./fixtures', import.meta.url))
const account = join(scratch, 'account'), native = join(account, 'native'), bin = join(scratch, 'bin')
for (const path of [home, source, cwd, account, native, bin]) mkdirSync(path, { mode: 0o700 })
const codex = join(bin, 'codex')
copyFileSync(join(fixtures, 'codex_daemon.py'), codex)
chmodSync(codex, 0o700)
copyFileSync(join(fixtures, 'codex_worker.py'), join(bin, 'codex_worker.py'))
writeFileSync(join(home, 'config.json'), JSON.stringify({ network: { codex: { mode: 'off' }, guard: { mode: 'allow', countries: ['FI'] } } }), { mode: 0o600 })
writeFileSync(join(home, '.rust-core-scratch'), 'pult-rust-scratch-v1\n', { mode: 0o600 })
const paths = layout(home)
const gitEnv = { PATH: '/usr/bin:/bin', HOME: scratch, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1' }
const git = (folder, ...args) => execFileSync('/usr/bin/git', ['-C', folder, ...args], { encoding: 'utf8', env: gitEnv }).trim()
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
let child, client, exited
async function start() {
  let stderr = ''
  child = spawn(process.argv[2], ['--home', home, 'daemon', 'serve'], {
    env: {
      ...gitEnv, HOME: account, PULT_TEST: '1', PULT_CODEX_BIN: codex, PULT_CURL_BIN: join(fixtures, 'curl_loc_fi.sh'),
      GIT_DIR: join(scratch, 'foreign'), GIT_INDEX_FILE: join(scratch, 'bad-index'),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  child.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-4000) })
  exited = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  const deadline = Date.now() + 5000
  while (!existsSync(paths.sock) || !existsSync(paths.token)) {
    assert.equal(child.exitCode, null, stderr)
    assert.ok(Date.now() < deadline, 'daemon startup deadline')
    await delay(10)
  }
  client = await connectClient(paths, { client: 'shell', timeoutMs: 12000 })
}
async function stop() {
  await client.request('daemon.stop')
  client.close()
  client = null
  assert.equal(await exited, 0)
}
const candidates = () => git(source, 'worktree', 'list', '--porcelain')
const code = wanted => e => e.code === wanted
const baseParams = { kind: 'codex', cwd, approval: 'read-only', origin: 'user' }

try {
  git(source, 'init', '-q', '--initial-branch=main')
  git(source, 'config', 'user.email', 'fixture@example.com')
  git(source, 'config', 'user.name', 'Scratch fixture')
  writeFileSync(join(cwd, 'file.txt'), 'base\n')
  git(source, 'add', 'sub/file.txt')
  git(source, 'commit', '-qm', 'base')
  const baseCommit = git(source, 'rev-parse', 'HEAD')
  git(source, 'branch', 'existing', baseCommit)
  const hook = join(source, '.git/hooks/post-checkout')
  writeFileSync(hook, '#!/bin/sh\n: > "$HOME/hook-ran"\n', { mode: 0o700 })
  chmodSync(hook, 0o700)
  await start()

  const request = { ...baseParams, requestId: randomUUID(), worktree: 'test/native', base: 'HEAD' }
  const reservation = await client.request('agent.start', { ...request, reserveOnly: true })
  assert.equal(reservation.phase, 'name-reserved')
  assert.ok(!existsSync(join(home, 'worktrees')))
  const created = await client.request('agent.start', request)
  assert.equal(created.name, reservation.name)
  assert.equal(created.phase, 'registered')
  assert.equal(created.worktreeAction, 'created')
  assert.equal(created.worktree.branch, 'test/native')
  assert.equal(created.worktree.repo, source)
  assert.equal(created.cwd, join(created.worktree.path, 'sub'))
  assert.equal(git(created.cwd, 'branch', '--show-current'), 'test/native')
  assert.equal(git(created.cwd, 'rev-parse', 'HEAD'), baseCommit)
  assert.equal(readFileSync(join(created.cwd, 'file.txt'), 'utf8'), 'base\n')
  assert.equal(git(cwd, 'branch', '--show-current'), 'main')
  assert.ok(!existsSync(join(home, 'hook-ran')))
  assert.ok(!existsSync(join(scratch, 'bad-index')))
  assert.equal((await client.request('agent.start', request)).name, created.name)
  await assert.rejects(client.request('agent.start', { ...request, base: baseCommit }), code('start_changed'))
  await assert.rejects(client.request('agent.start', { ...request, requestId: randomUUID() }), code('already_exists'))

  const second = await client.request('agent.start', { ...baseParams, requestId: randomUUID(), worktree: 'existing', base: 'invalid-but-ignored' })
  assert.equal(second.worktree.branch, 'existing')
  assert.equal(second.worktreeAction, 'checked-out')
  assert.equal(second.baseIgnored, true)
  assert.equal(git(second.cwd, 'rev-parse', 'HEAD'), baseCommit)
  const before = candidates()
  await assert.rejects(client.request('agent.start', { ...baseParams, requestId: randomUUID(), worktree: 'invalid-base', base: '--orphan' }), code('invalid_params'))
  assert.equal(candidates(), before)
  git(source, 'config', 'filter.fixture.smudge', 'exit 9')
  try {
    await assert.rejects(client.request('agent.start', { ...baseParams, requestId: randomUUID(), worktree: 'unsafe-filter' }), code('not_implemented'))
    assert.equal(candidates(), before)
  } finally { git(source, 'config', '--unset', 'filter.fixture.smudge') }
  const conditional = 'includeIf.onbranch:unsafe-conditional.path'
  git(source, 'config', conditional, '/dev/null')
  try {
    await assert.rejects(client.request('agent.start', { ...baseParams, requestId: randomUUID(), worktree: 'unsafe-conditional' }), code('not_implemented'))
    assert.equal(candidates(), before)
  } finally { git(source, 'config', '--unset', conditional) }

  // Model Git-complete/registry-not-yet-committed using only owned scratch data.
  await stop()
  const registry = join(home, 'sessions.json')
  const saved = JSON.parse(readFileSync(registry, 'utf8'))
  saved.sessions = saved.sessions.filter(row => row.name !== created.name)
  writeFileSync(registry, JSON.stringify(saved), { mode: 0o600 })
  const receiptPath = join(home, 'start', request.requestId + '.json')
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
  assert.equal(receipt.worktreePlan.commit, baseCommit)
  receipt.phase = 'worktree'
  writeFileSync(receiptPath, JSON.stringify(receipt), { mode: 0o600 })
  writeFileSync(join(cwd, 'file.txt'), 'new main\n')
  git(source, 'add', 'sub/file.txt')
  git(source, 'commit', '-qm', 'advance source branch')
  await start()
  assert.equal((await client.request('agent.startStatus', { requestId: request.requestId })).worktreePlan, undefined)
  await client.request('draft.remove', { id: request.requestId })
  assert.equal(JSON.parse(readFileSync(receiptPath, 'utf8')).worktreePlan.commit, baseCommit)
  const restored = await client.request('agent.start', request)
  assert.equal(restored.name, created.name)
  assert.deepEqual(restored.worktree, created.worktree)
  assert.equal(git(restored.cwd, 'rev-parse', 'HEAD'), baseCommit)
  assert.equal(candidates().split('branch refs/heads/test/native').length - 1, 1)
  const prompt = 'fixture first message in the linked checkout'
  const sent = await client.request('agent.start', { ...request, prompt })
  assert.equal(sent.phase, 'running')
  assert.equal(sent.promptSent, true)
  const frames = readCompleteJsonl(join(native, 'messages.jsonl'))
  assert.equal(frames.find(frame => frame.method === 'thread/start').params.cwd, restored.cwd)
  assert.equal(frames.filter(frame => frame.method === 'turn/start' && frame.params.input.some(item => item.text === prompt)).length, 1)
  await stop()
  console.log('worktree creates pinned checkout, preserves ownership and recovers after restart')
} finally {
  client?.close()
  if (child?.exitCode === null) {
    child.kill('SIGTERM')
    await exited
  }
  rmSync(scratch, { recursive: true, force: true })
}
