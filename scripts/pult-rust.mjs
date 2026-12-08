#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../dist/cli/main.js', import.meta.url))
if (!existsSync(cli)) {
  console.error('Build the Pult checkout first: npm ci && npm run build')
  process.exitCode = 1
} else {
  const result = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, PULT_RUST_PREVIEW: '1', PULT_HOME: process.env['PULT_RUST_HOME'] || join(homedir(), '.pult-rust') },
  })
  if (result.error) console.error(result.error.message)
  process.exitCode = result.status ?? 1
}
