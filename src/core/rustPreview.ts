import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { coversDir, resolveHome } from './paths.js'

export const isRustPreview = (env: NodeJS.ProcessEnv = process.env): boolean => env['PULT_RUST_PREVIEW'] === '1'
const SCRATCH_MARKER = 'pult-rust-scratch-v1\n'

function entry(path: string): Stats | null {
  try { return lstatSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function hasScratchMarker(home: string): boolean {
  const marker = join(home, '.rust-core-scratch')
  if (!entry(marker)?.isFile()) return false
  const fd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size !== SCRATCH_MARKER.length) return false
    const bytes = Buffer.alloc(SCRATCH_MARKER.length + 1)
    const length = readSync(fd, bytes)
    return bytes.toString('utf8', 0, length) === SCRATCH_MARKER
  } finally { closeSync(fd) }
}

function canonicalCandidate(path: string): string {
  try { return realpathSync.native(path) } catch (error) {
    const parent = dirname(path)
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error
    return join(canonicalCandidate(parent), basename(path))
  }
}

/** Validate before a launcher or Electron can create files in the selected home. */
export function rustPreviewHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env['PULT_HOME']?.trim()
  if (!raw || !isAbsolute(raw)) throw new Error('Rust preview requires an absolute PULT_HOME')
  const home = resolveHome(env)
  const candidate = canonicalCandidate(home)
  const stable = [join(homedir(), '.pult'), env['PULT_RUST_PACKAGE_HOME']].filter((dir): dir is string => !!dir)
  for (const dir of stable) {
    const installed = canonicalCandidate(dir)
    if (coversDir(candidate, installed) || coversDir(installed, candidate)) {
      throw new Error('Rust preview requires a home separate from ~/.pult and the installed profile')
    }
  }
  const state = entry(home)
  if (state && (!state.isDirectory() || (state.mode & 0o077) !== 0)) {
    throw new Error('Rust preview home must be a private directory (0700)')
  }
  const existingState = ['events', 'config.json', 'sessions.json', 'schedules.json', 'drafts', 'folders.json', 'consent.json']
  if (!existingState.some(name => entry(join(home, name)))) return home
  if (!hasScratchMarker(home)) throw new Error('Rust preview cannot open an existing Node home')
  return home
}
