import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { connectClient } from '../../dist/cli/client.js'
import { layout } from '../../dist/core/paths.js'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../..', import.meta.url))
const scratch = mkdtempSync('/tmp/pult-preview-')
const paths = layout(join(scratch, 'home'))
const account = join(scratch, 'account')
const project = join(scratch, 'project')
const bin = join(scratch, 'bin')
for (const dir of [account, join(account, 'native'), project, bin]) mkdirSync(dir, { mode: 0o700 })
const fixture = name => join(dirname(fileURLToPath(import.meta.url)), 'fixtures', name)
const codex = join(bin, 'codex')
copyFileSync(fixture('codex_daemon.py'), codex)
chmodSync(codex, 0o700)
copyFileSync(fixture('codex_worker.py'), join(bin, 'codex_worker.py'))

const env = {
  HOME: account, PATH: '/usr/bin:/bin', PULT_LANG: 'en', PULT_TEST: '1',
  PULT_TEST_NET: 'ok', PULT_RUST_HOME: paths.home, PULT_RUST_BIN: resolve(process.argv[2]),
  PULT_CODEX_BIN: codex, PULT_CURL_BIN: fixture('curl_loc_fi.sh'),
}
const preview = (args, extra = {}) => exec(process.execPath, [join(root, 'scripts/pult-rust.mjs'), ...args], { env: { ...env, ...extra }, timeout: 15_000 })
const node = args => exec(process.execPath, [join(root, 'dist/cli/main.js'), ...args], { env: { ...env, PULT_HOME: paths.home }, timeout: 15_000 })
const json = async promise => JSON.parse((await promise).stdout)
const lock = () => JSON.parse(readFileSync(paths.lock, 'utf8'))
let owner
try {
  const stable = join(account, '.pult')
  await assert.rejects(preview(['daemon', 'start'], { PULT_RUST_HOME: stable }), /separate from ~[/]\.pult/)
  assert.equal(existsSync(stable), false)
  mkdirSync(stable, { mode: 0o700 })
  const alias = join(scratch, 'stable-alias')
  symlinkSync(stable, alias)
  await assert.rejects(preview(['daemon', 'start'], { PULT_RUST_HOME: join(alias, 'nested') }), /separate from ~[/]\.pult/)
  assert.equal(existsSync(join(stable, 'nested')), false)
  await assert.rejects(preview(['daemon', 'start'], { PULT_RUST_BIN: join(bin, 'missing') }), /Rust daemon is missing/)
  assert.equal(existsSync(paths.home), false)

  const starts = await Promise.all([
    json(preview(['daemon', 'start', '--json'])),
    json(preview(['daemon', 'start', '--json'])),
  ])
  for (const { status } of starts) {
    assert.equal(status.backend, 'rust')
    assert.equal(status.pid, lock().pid)
  }
  assert.equal(lock().cmd, 'pultd-rust')
  assert.equal(starts.filter(start => start.started).length, 1)
  await assert.rejects(preview(['daemon', 'install']), /Service installation.*unavailable/)

  writeFileSync(paths.config, JSON.stringify({ network: { guard: { mode: 'allow', countries: ['FI'] } } }), { mode: 0o600 })
  await preview(['agent', 'start', 'smoke', '--kind', 'codex', '--cwd', project, '--approval', 'read-only'])
  await preview(['agent', 'prompt', 'smoke', 'launcher interop', '--wait', '--timeout', '10000'])
  const read = await preview(['agent', 'read', 'smoke'])
  assert.match(read.stdout, /\bdone\b/)
  const before = readFileSync(paths.journal)

  await preview(['daemon', 'stop'])
  assert.equal(existsSync(paths.lock), false)
  const restart = await json(preview(['daemon', 'start', '--json']))
  assert.equal(restart.status.backend, 'rust')
  assert.notEqual(restart.status.pid, starts[0].status.pid)
  assert.equal((await preview(['agent', 'read', 'smoke'])).stdout, read.stdout)
  assert.deepEqual(readFileSync(paths.journal), before)
  await preview(['daemon', 'stop'])

  // The legacy client/runtime can read the durable Rust-period transcript.
  const reverted = await json(node(['daemon', 'start', '--json']))
  assert.equal(reverted.status.backend, undefined)
  assert.match((await node(['agent', 'read', 'smoke'])).stdout, /\bdone\b/)
  await assert.rejects(preview(['daemon', 'start']), /wrong_backend/)
  await assert.rejects(preview(['daemon', 'stop']), /wrong_backend/)
  assert.equal(lock().pid, reverted.status.pid)
  owner = await connectClient(paths)
  assert.equal(owner.daemon.pid, reverted.status.pid)
  await node(['daemon', 'stop'])
} finally {
  owner?.close()
  await node(['daemon', 'stop']).catch(() => {})
  rmSync(scratch, { recursive: true, force: true })
}
