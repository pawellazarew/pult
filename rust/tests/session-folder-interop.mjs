import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectClient } from '../../dist/cli/client.js'
import { createFolderStore, folderIdentity } from '../../dist/core/folders.js'
import { layout } from '../../dist/core/paths.js'
import { createExternalSessions } from '../../dist/sessions/external.js'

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
const root = fileURLToPath(new URL('../..', import.meta.url))
const account = join(scratch, 'account')
const native = join(account, 'native')
const installed = join(scratch, 'installed')
for (const dir of [account, native, installed]) mkdirSync(dir, { mode: 0o700 })
const claude = join(installed, 'claude')
copyFileSync(join(root, 'rust/tests/fixtures/claude_daemon.py'), claude)
chmodSync(claude, 0o700)
writeFileSync(join(home, '.rust-core-scratch'), 'pult-rust-scratch-v1\n', { mode: 0o600 })
writeFileSync(join(home, 'config.json'), JSON.stringify({ network: { claude: { mode: 'off' }, guard: { mode: 'allow', countries: ['FI'] } } }), { mode: 0o600 })
const fixtureEnv = { ...process.env, HOME: account, PULT_TEST: '1', PULT_CLAUDE_BIN: claude, PULT_CODEX_BIN: join(installed, 'missing-codex'), PULT_CURL_BIN: join(root, 'rust/tests/fixtures/curl_loc_fi.sh') }
for (const key of ['PULT_MEMORY_KEY', 'PULT_MEMORY_TURN_KEY', 'PULT_WORKER_HOLDER_BIN', 'PULT_HOLDER_BIN', 'PULT_ASK_KEY', 'PULT_ASK_SESSION']) delete fixtureEnv[key]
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
  const timedStore = createFolderStore(paths.folders, () => new Date('2026-11-29T00:00:00Z'))
  const history = join(scratch, 'history')
  const gone = join(scratch, 'gone')
  const goneAlias = join(scratch, 'gone-alias')
  const archivedPath = join(scratch, 'archived')
  for (const dir of [history, gone, archivedPath]) mkdirSync(dir)
  symlinkSync(gone, goneAlias)
  timedStore.use(history)
  timedStore.use(goneAlias)
  // The missing display path still resolves to its exact historical row.
  unlinkSync(goneAlias)
  renameSync(gone, gone + '-old')
  await client.request('agent.start', { name: 'folder-archived', kind: 'codex', cwd: archivedPath })
  await client.request('agent.archive', { name: 'folder-archived', archived: true })
  await client.request('agent.start', { name: 'folder-general', kind: 'codex', scope: 'general' })
  const folderList = async () => (await client.request('folders.list')).folders
  const sorted = items => [...items].sort((a,b) => a.key.localeCompare(b.key))
  assert.deepEqual(sorted(await folderList()), sorted(timedStore.entries()))
  const localRecent = (await client.request('folders.recent', { limit: 20 })).folders
  assert.ok(localRecent.some(row => row.path === history && row.source === 'pult'))
  assert.ok(localRecent.some(row => row.path === repo && row.source === 'pult' && row.access === undefined))
  assert.ok(!localRecent.some(row => [gone, goneAlias, archivedPath].includes(row.path) || row.path.includes('/conversations/')))
  assert.equal((await client.request('folders.recent', { limit: 0 })).folders.length, 1)

  const claudeRoot = join(home, 'claude-projects')
  const claudeProject = join(claudeRoot, 'fixture-project')
  const codexDay = join(home, 'codex-sessions', '2026', '12', '01')
  const codexArchive = join(home, 'codex-archived-sessions', '2026', '12', '01')
  const accountProjects = join(account, '.claude', 'projects', 'shadow')
  for (const dir of [claudeProject, codexDay, codexArchive, accountProjects]) mkdirSync(dir, { recursive: true })
  const claudeCwd = join(scratch, 'native-claude')
  const codexCwd = join(scratch, 'native-codex')
  const poison = join(scratch, 'excluded-transcripts')
  for (const dir of [claudeCwd, codexCwd, poison]) mkdirSync(dir)
  const nativeDate = new Date('2030-12-01T10:01:02.000Z')
  const codexDate = new Date(nativeDate.getTime() + 1000)
  const transcript = (file, rows, at = nativeDate) => {
    writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    utimesSync(file, at, at)
    return file
  }
  const claudePath = (dir = claudeProject) => join(dir, `${randomUUID()}.jsonl`)
  const privateTitle = 'private fixture title that must never appear in folders.recent'
  const claudeLog = transcript(claudePath(), [
    { type: 'user', cwd: poison, message: { content: privateTitle } },
    { type: 'assistant', message: { content: 'padding'.repeat(40_000) } },
    { type: 'user', cwd: history },
    { type: 'user', cwd: claudeCwd, customTitle: privateTitle, access: 'full' },
    { isSidechain: true, cwd: poison },
  ])
  const providers = createExternalSessions({
    claudeRoot,
    async codexRequest() { assert.fail('unexpected Codex app-server request in folder fixture') },
  })
  const claudeNode = (await providers.list('claude')).sessions[0]
  assert.equal(claudeNode.cwd, claudeCwd)
  assert.equal(claudeNode.title, privateTitle)
  const codexId = randomUUID()
  const codexPath = (id, dir = codexDay, suffix = '') => join(dir, `rollout-2026-12-01T10-00-00-${id}${suffix}.jsonl`)
  const codexMeta = (id, cwd) => ({ type: 'session_meta', payload: { id, cwd, title: privateTitle, access: 'full' } })
  const codexLog = transcript(codexPath(codexId, codexDay, `_${randomUUID()}`), [
    codexMeta(codexId, codexCwd),
    codexMeta(randomUUID(), poison),
    { type: 'response_item', payload: { content: privateTitle } },
  ], codexDate)
  const homeShadow = transcript(claudePath(accountProjects), [{ cwd: poison }])
  symlinkSync(homeShadow, claudePath())
  linkSync(transcript(join(scratch, 'outside-history.jsonl'), [{ cwd: poison }]), claudePath())
  const symlinkProject = join(claudeRoot, 'symlink-project')
  symlinkSync(accountProjects, symlinkProject)
  transcript(codexPath(randomUUID()), [codexMeta(randomUUID(), poison)])
  transcript(codexPath(codexId, codexArchive), [codexMeta(codexId, poison)])
  transcript(join(home, 'codex-sessions', 'auth.json'), [codexMeta(codexId, poison)])
  execFileSync('mkfifo', [claudePath()], { timeout: 5000 })
  const logsBefore = [readFileSync(claudeLog), readFileSync(codexLog)]
  const withProviders = (await client.request('folders.recent', { limit: 20 })).folders
  const providerRows = withProviders.filter(row => row.source !== 'pult')
  assert.deepEqual(providerRows, [
    { path: codexCwd, at: codexDate.toISOString(), source: 'codex' },
    { path: claudeCwd, at: claudeNode.updatedAt, source: 'claude' },
  ])
  assert.ok(!JSON.stringify(withProviders).includes(privateTitle))
  assert.deepEqual([readFileSync(claudeLog), readFileSync(codexLog)], logsBefore)
  renameSync(claudeRoot, `${claudeRoot}-absent`)
  assert.ok(!(await client.request('folders.recent', { limit: 20 })).folders.some(row => row.source === 'claude'))
  assert.equal((await client.request('daemon.status')).nativeRuntime.initialized, false)
  await assert.rejects(client.request('folders.forget', { path: 'relative' }), err => err.code === 'invalid_params')
  assert.equal((await client.request('folders.forget', { path: goneAlias })).forgotten, true)
  assert.equal((await client.request('folders.forget', { path: goneAlias })).forgotten, false)
  assert.equal((await client.request('folders.clearHistory')).cleared, 2)
  assert.equal((await client.request('folders.clearHistory')).cleared, 0)
  const remaining = createFolderStore(paths.folders).entries()
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0].access, 'full')
  assert.equal(remaining[0].lastUsedAt, undefined)
  assert.deepEqual(await folderList(), remaining)

  const inherited = { kind: 'claude', cwd: impostor, approval: 'inherit', confirm: true }
  await assert.rejects(client.request('agent.start', { ...inherited, kind: 'codex' }), err => err.code === 'invalid_params')
  await assert.rejects(client.request('agent.start', { kind: 'claude', scope: 'general', approval: 'inherit' }), err => err.code === 'not_implemented')
  await assert.rejects(client.request('agent.start', { ...inherited, origin: 'link' }), err => err.code === 'link_full_refused')
  await assert.rejects(client.request('agent.start', inherited), err => err.code === 'consent_required')
  writeFileSync(paths.consent, JSON.stringify({ version: 1, rev: 3, providers: ['claude'], grantedAt: '2026-11-30T00:00:00.000Z' }), { mode: 0o600 })
  await assert.rejects(client.request('agent.start', { ...inherited, consentRev: 2 }), err => err.code === 'consent_changed')
  const bypass = await client.request('agent.start', { ...inherited, name: 'confirmed-inherit', consentRev: 3, origin: 'link', approvalOrigin: 'explicit' })
  assert.equal(bypass.approval, 'inherit')
  assert.equal(bypass.status, 'cold')
  assert.equal((await client.request('daemon.status')).nativeRuntime.initialized, false)

  // This project starts under a non-bypass profile; the native CLI must be
  // allowed to inherit settings, so no explicit permission-mode flag is sent.
  unlinkSync(join(home, 'claude-managed-settings.json'))
  mkdirSync(join(impostor, '.claude'))
  writeFileSync(join(impostor, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { defaultMode: 'plan' } }))
  const inheritedStamp = ref((await preflight(impostor)).folder)
  const composed = await client.request('agent.start', {
    ...inherited, name: 'inherit-compose', folder: inheritedStamp, origin: 'user',
    requestId: randomUUID(), prompt: 'first inherited Claude message',
  })
  assert.equal(composed.approval, 'inherit')
  assert.equal(composed.promptSent, true)
  const launched = readFileSync(join(native, 'launches.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(launched.length, 1)
  assert.equal(launched[0].name, 'inherit-compose')
  assert.equal(launched[0].args.includes('--permission-mode'), false)
  const nativeInput = JSON.parse(readFileSync(join(native, 'inputs.jsonl'), 'utf8'))
  assert.ok(nativeInput.input.message.content.some(block => block.text === 'first inherited Claude message'))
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
