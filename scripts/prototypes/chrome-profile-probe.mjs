// Disposable #123 experiment. Tests profile and page routing, not Chrome's consent dialog.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const chrome = process.argv[2] ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const version = '1.16.0'
await access(chrome)
const scratch = await mkdtemp(join(tmpdir(), 'pult-chrome-profile-probe-'))
const children = new Set()

function start(command, args, options) {
  const child = spawn(command, args, options)
  const exited = new Promise((resolve) => {
    child.once('error', (error) => resolve(error))
    child.once('close', (code) => resolve(code))
  })
  const process = { child, exited }
  children.add(process)
  void exited.then(() => children.delete(process))
  return process
}

async function stop({ child, exited }) {
  child.kill('SIGTERM')
  const timeout = setTimeout(() => child.kill('SIGKILL'), 3000)
  try { await exited } finally { clearTimeout(timeout) }
}

const site = createServer((request, response) => {
  const page = new URL(request.url, 'http://localhost').pathname
  const headers = { 'Content-Type': 'text/html; charset=utf-8' }
  if (page === '/sign-in') {
    response.writeHead(303, { 'Set-Cookie': 'probe_session=valid; HttpOnly; SameSite=Lax; Path=/', Location: '/account' })
    response.end()
    return
  }
  const signedIn = request.headers.cookie?.split('; ').includes('probe_session=valid')
  const heading = page === '/other' ? 'Other tab' : signedIn ? 'Signed in to test account' : 'Signed out'
  response.writeHead(200, headers)
  response.end(`<!doctype html><meta charset="utf-8"><title>${heading}</title><h1>${heading}</h1>`)
})

function connect(profile) {
  const proc = start(join(scratch, 'node_modules', '.bin', 'chrome-devtools-mcp'), [
    '--autoConnect', '--userDataDir', profile, '--pageIdRouting',
    '--no-usage-statistics', '--no-performance-crux',
    '--no-category-performance', '--no-category-network',
  ], { stdio: ['pipe', 'pipe', 'inherit'] })
  const { child, exited } = proc
  const lines = createInterface({ input: child.stdout })
  const pending = new Map()
  let id = 0
  let closed = false
  child.stdin.on('error', () => { /* exited settles pending requests */ })
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    pending.get(message.id)?.(message)
  })
  const send = (payload) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n')
  async function request(method, params) {
    if (closed) throw new Error('Chrome connection closed')
    const requestId = ++id
    const reply = new Promise((resolve) => pending.set(requestId, resolve))
    const timeout = AbortSignal.timeout(20_000)
    try {
      send({ id: requestId, method, params })
      const message = await Promise.race([
        reply,
        exited.then(() => { throw new Error('Chrome DevTools MCP exited') }),
        new Promise((_, reject) => timeout.addEventListener('abort', () => reject(new Error(`Timed out: ${method}`)), { once: true })),
      ])
      if (message.error) throw new Error(message.error.message)
      return message.result
    } finally { pending.delete(requestId) }
  }
  return {
    async initialize() {
      await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pult-profile-probe', version: '0.1.0' } })
      send({ method: 'notifications/initialized' })
    },
    async call(name, args = {}) {
      const result = await request('tools/call', { name, arguments: args })
      const output = result.content.map(({ text }) => text).join('\n')
      if (result.isError) throw new Error(output)
      return output
    },
    async close() {
      closed = true
      await stop(proc)
    },
  }
}

async function launch(name, url) {
  const profile = join(scratch, name)
  const proc = start(chrome, [
    `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--headless=new',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-renderer-backgrounding', '--disable-background-timer-throttling', url,
  ], { stdio: 'ignore' })
  for (let attempt = 0; attempt < 100; attempt++) {
    if (!children.has(proc)) throw new Error(`Chrome exited: ${name}`)
    try {
      await access(join(profile, 'DevToolsActivePort'))
      return connect(profile)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      await delay(100)
    }
  }
  throw new Error(`Chrome debugging endpoint did not start: ${name}`)
}

async function pageId(browser, url) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const pages = await browser.call('list_pages')
    for (const line of pages.split('\n')) {
      const match = line.match(/^\s*(\d+):.*\(([^()]*)\)(?: \[selected\])?$/)
      if (match?.[2] === url) return Number(match[1])
    }
    await delay(100)
  }
  throw new Error(`Page ID missing for ${url}: ${await browser.call("list_pages")}`)
}

// The host supplies the owner and page from a host-side selection.
// The agent receives one inspect operation and cannot send a pageId or select another page.
function createInspectionGrant(browser, owner, pageId) {
  let revoked = false
  return {
    async inspect(caller) {
      if (revoked || caller !== owner) throw new Error('No access to this tab')
      return browser.call('take_snapshot', { pageId })
    },
    revoke() { revoked = true },
  }
}

try {
  const installed = start('npm', [
    'install', '--prefix', scratch, '--ignore-scripts', '--no-audit', '--no-fund',
    `chrome-devtools-mcp@${version}`,
  ], { stdio: 'inherit' })
  assert.equal(await installed.exited, 0, 'Install Chrome DevTools MCP')
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${site.address().port}`
  const [work, other] = await Promise.all([launch('work', base + '/sign-in'), launch('other', base + '/account')])
  await Promise.all([work.initialize(), other.initialize()])

  // Wait for the local redirect to finish before looking up its page ID.
  const workAccount = await pageId(work, base + '/account')
  const otherAccount = await pageId(other, base + '/account')
  assert.match(await work.call('take_snapshot', { pageId: workAccount }), /Signed in to test account/)
  assert.match(await other.call('take_snapshot', { pageId: otherAccount }), /Signed out/)
  console.log('PASS separate Chrome data directories preserve distinct test sessions')

  await work.call('new_page', { url: base + '/other' })
  const workOther = await pageId(work, base + '/other')
  const firstChat = createInspectionGrant(work, 'first-chat', workAccount)
  const secondChat = createInspectionGrant(work, 'second-chat', workOther)
  const [account, tab] = await Promise.all([
    firstChat.inspect('first-chat'),
    secondChat.inspect('second-chat'),
  ])
  assert.match(account, /Signed in to test account/)
  assert.match(tab, /Other tab/)
  assert.doesNotMatch(await other.call('list_pages'), /\/other/)
  console.log('PASS concurrent page reads respect their page IDs')

  await assert.rejects(() => firstChat.inspect('second-chat'), /No access/)
  firstChat.revoke()
  await assert.rejects(() => firstChat.inspect('first-chat'), /No access/)
  assert.match(await secondChat.inspect('second-chat'), /Other tab/)
  await work.close()

  const reconnected = connect(join(scratch, 'work'))
  await reconnected.initialize()
  await pageId(reconnected, base + '/account')
  const newTab = await reconnected.call('new_page', { url: base + '/account?reconnected' })
  assert.match(newTab, /Signed in to test account/)
  const reopened = await pageId(reconnected, base + '/account?reconnected')
  assert.match(await reconnected.call('take_snapshot', { pageId: reopened }), /Signed in to test account/)
  await assert.rejects(() => firstChat.inspect('first-chat'), /No access/)
  assert.match(await other.call('take_snapshot', { pageId: otherAccount }), /Signed out/)
  console.log('PASS chat ownership, grant revocation and reconnection without a new sign-in')
} finally {
  await Promise.all([...children].map(stop))
  site.close()
  await rm(scratch, { recursive: true, force: true, maxRetries: 5 })
}
