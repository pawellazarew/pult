// The Electron shell and daemon share a private PULT_HOME. A large snapshot or journal
// travels outside the 1 MiB NDJSON frame, addressed only by an opaque one-use ID.
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { MAX_LINE_BYTES } from '../core/ndjson.js'

type Direction = 'request' | 'response'
export type FlowEnvelope = { value?: unknown; transfer?: string }
const validId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const directory = (home: string) => join(home, 'run', 'flow-transfers')
function fileFor(home: string, direction: Direction, id: string) {
  if (typeof id !== 'string' || !validId.test(id)) throw Error('Некорректный ID передачи флоу')
  return join(directory(home), direction + '-' + id)
}

export function packFlowValue(home: string, direction: Direction, value: unknown): FlowEnvelope {
  const json = JSON.stringify(value)
  if (json === undefined || Buffer.byteLength(json) <= MAX_LINE_BYTES / 2) return {value}
  mkdirSync(directory(home), {recursive:true, mode:0o700})
  const transfer = randomUUID()
  writeFileSync(fileFor(home, direction, transfer), json, {flag:'wx', mode:0o600})
  return {transfer}
}

export function dropFlowTransfer(home: string, direction: Direction, transfer: string) {
  try { unlinkSync(fileFor(home, direction, transfer)) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

export function unpackFlowValue(home: string, direction: Direction, envelope: FlowEnvelope): unknown {
  if (envelope.transfer === undefined) return envelope.value
  const file = fileFor(home, direction, envelope.transfer)
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!fstatSync(fd).isFile()) throw Error('Некорректная передача флоу')
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally { closeSync(fd); dropFlowTransfer(home, direction, envelope.transfer) }
}

export function expireFlowTransfers(home: string) {
  const dir = directory(home)
  try {
    for (const name of readdirSync(dir)) {
      if (!/^(request|response)-/.test(name) || !validId.test(name.slice(name.indexOf('-') + 1))) continue
      const file = join(dir, name)
      try { if (statSync(file).mtimeMs < Date.now() - 86400000) unlinkSync(file) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}
