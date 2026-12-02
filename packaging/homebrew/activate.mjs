// This module runs with the Node and package shipped inside the cask app.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureLayout, paths } from './package/dist/core/paths.js'
import { refuseRunningTurns, updateFrom } from './package/dist/update/update.js'
import { readPin } from './package/dist/update/runtime.js'

const root = fileURLToPath(new URL('.', import.meta.url))
const layout = paths()
const io = { out: console.error, err: console.error }
if (await refuseRunningTurns(layout, io, { force: false })) process.exit(1)
ensureLayout(layout)
const pin = readPin(join(root, 'package'))
const dest = join(layout.runtime, `node-v${pin.version}-darwin-arm64`)
mkdirSync(layout.runtime, { recursive: true, mode: 0o700 })
if (!existsSync(join(dest, 'bin/node'))) {
  const tmp = mkdtempSync(join(layout.runtime, '.cask-'))
  try {
    cpSync(join(root, 'node'), join(tmp, 'node'), { recursive: true, verbatimSymlinks: true })
    try { renameSync(join(tmp, 'node'), dest) }
    catch (error) { if (!existsSync(join(dest, 'bin/node'))) throw error }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}
process.exitCode = await updateFrom(layout, io, join(root, 'pult.tgz'), {
  expectVersion: readFileSync(join(root, 'version'), 'utf8').trim(),
})
