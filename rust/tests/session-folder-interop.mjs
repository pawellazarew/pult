import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectClient } from '../../dist/cli/client.js'
import { createFolderStore, folderIdentity } from '../../dist/core/folders.js'
import { layout } from '../../dist/core/paths.js'

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'pult-preflight-')))
const home = join(scratch, 'home')
const repo = join(scratch, 'project')
const alias = join(scratch, 'alias')
const worktree = join(scratch, 'linked')
mkdirSync(home, { mode: 0o700 })
mkdirSync(repo)
mkdirSync(join(repo, '.claude'))
symlinkSync(repo, alias)
const paths = layout(home)
const fixtureEnv = { ...process.env, PULT_TEST: '1' }
const child = spawn(process.argv[2], ['--home', home, 'daemon', 'serve'], { env: fixtureEnv, stdio: ['ignore', 'ignore', 'pipe'] })
let stderr = ''
child.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-4000) })
const exited = new Promise((resolve, reject) => {
  child.once('error', reject)
  child.once('exit', resolve)
})
let client
try {
  const deadline = Date.now() + 5000
  while (!existsSync(paths.sock) || !existsSync(paths.token)) {
    assert.equal(child.exitCode, null, stderr)
    assert.ok(Date.now() < deadline, 'daemon startup deadline')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  client = await connectClient(paths)
  const preflight = (cwd, extra) => client.request('agent.preflight', { cwd, ...extra })
  await assert.rejects(preflight('relative'), err => err.code === 'invalid_params')
  await assert.rejects(preflight('/bad\0path'), err => err.code === 'invalid_params')
  assert.deepEqual(await preflight(join(scratch, 'missing')), { cwd: join(scratch, 'missing'), ok: false, refusal: 'missing' })
  writeFileSync(join(home, 'claude-settings.json'), JSON.stringify({ permissions: { defaultMode: 'plan' } }))
  writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }))
  writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { defaultMode: 'auto' } }))
  assert.deepEqual(await preflight(alias), { cwd: alias, ok: true, folder: folderIdentity(alias), inheritMode: 'auto' })
  assert.equal((await preflight(scratch)).inheritMode, 'plan')
  assert.equal((await preflight(scratch)).refusal, 'covers_pult_home')
  assert.equal((await preflight(scratch, { worktree: true })).ok, true)
  writeFileSync(join(home, 'claude-managed-settings.json'), JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }))
  assert.equal((await preflight(alias)).inheritMode, 'bypassPermissions')

  // Build real linked-worktree metadata using test-only git config.
  const gitEnv = {
    PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Pult fixture', GIT_AUTHOR_EMAIL: 'pult@example.invalid',
    GIT_COMMITTER_NAME: 'Pult fixture', GIT_COMMITTER_EMAIL: 'pult@example.invalid',
  }
  const git = (...args) => execFileSync('git', args, { cwd: repo, env: gitEnv, timeout: 5000 })
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'fixture')
  git('worktree', 'add', '-q', '-b', 'preflight-fixture', worktree)
  const store = createFolderStore(paths.folders, () => new Date('2026-11-30T00:00:00Z'))
  store.use(alias)
  store.remember(repo, 'full')
  const persisted = readFileSync(paths.folders)
  assert.deepEqual((await preflight(alias)).folder, store.recall(alias))
  assert.deepEqual((await preflight(worktree)).folder, store.recall(worktree))
  assert.equal((await preflight(worktree)).folder.mapped, true)
  assert.equal((await preflight(worktree)).folder.access, undefined)
  assert.deepEqual(readFileSync(paths.folders), persisted)
  const impostor = join(scratch, 'impostor')
  mkdirSync(impostor)
  writeFileSync(join(impostor, '.git'), readFileSync(join(worktree, '.git')))
  assert.equal((await preflight(impostor)).folder.key, impostor)

  const ref = ({ key, dev, ino }) => ({ key, dev, ino })
  const folder = ref((await preflight(alias)).folder)
  const common = { kind: 'codex', approval: 'ask', cwd: alias }
  const badStart = { ...common, name: 'replaced', requestId: 'aa5ebe0c-21e0-41fb-ad29-b13bdaf18d7b' }
  await assert.rejects(client.request('agent.start', { ...badStart, folder: { key: repo } }), err => err.code === 'invalid_params')
  const created = await client.request('agent.start', { ...common, name: 'original', folder })
  assert.equal(created.cwd, repo)
  assert.equal(created.status, 'cold')
  const mapped = await client.request('agent.start', { ...common, cwd: worktree, name: 'linked', folder: ref((await preflight(worktree)).folder) })
  assert.equal(mapped.cwd, worktree)
  // Repoint the alias, then replace the original inode at the same path.
  unlinkSync(alias)
  symlinkSync(impostor, alias)
  await assert.rejects(client.request('agent.start', { ...badStart, folder }), err => err.code === 'folder_changed')
  renameSync(repo, join(scratch, 'project-old'))
  mkdirSync(repo)
  await assert.rejects(client.request('agent.start', { ...badStart, cwd: repo, folder }), err => err.code === 'folder_changed')
  assert.deepEqual((await preflight(repo)).folder, store.recall(repo))
  assert.equal((await preflight(repo)).folder.changed, true)
  assert.equal((await preflight(repo)).folder.access, undefined)
  await assert.rejects(client.request('agent.startStatus', { requestId: badStart.requestId }), err => err.code === 'not_found')
  assert.deepEqual((await client.request('agent.list')).sessions.map(row => row.name).sort(), ['linked', 'original'])
  const status = await client.request('daemon.status')
  assert.equal(status.nativeRuntime.initialized, false)
  assert.equal(status.lastEventId, 0)
  await client.request('daemon.stop')
  assert.equal(await exited, 0)
  console.log('folder preflight interoperates with Node folder memory and stale start guards')
} finally {
  client?.close()
  if (child.exitCode === null) {
    child.kill('SIGTERM')
    await exited
  }
  rmSync(scratch, { recursive: true, force: true })
}
