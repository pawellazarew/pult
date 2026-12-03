import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite } from '../service/fsutil.js'
import type { TurnOutcome } from '../adapters/types.js'
import type { SessionManager } from '../sessions/manager.js'

// Provider turn IDs restart at t1 with every daemon. The effect UUID identifies the
// particular dispatch even if a later daemon reuses both the session and turn ID.
export function createFlowTurnReceipts(home: string) {
  function file(id: string) {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw Error('Invalid workflow effect ID')
    return join(home, 'flows', 'receipts', id + '.json')
  }
  return {
    track(manager: Pick<SessionManager, 'exactTurn'>, name: string, turnId: string, id: string) {
      const path = file(id)
      const completion = manager.exactTurn(name, turnId)
      void completion?.then(outcome => {
        if (outcome.turnId === turnId && outcome.errorCode !== 'interrupted') {
          atomicWrite(path, JSON.stringify({name, ...outcome}), 0o600)
        }
      }).catch(() => {
        // Without a durable result, recovery leaves this effect for reconciliation.
      })
    },
    read(name: string, turnId: string | undefined, id: string) {
      const path = file(id)
      let record: TurnOutcome & {name: string}
      try { record = JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
      if (record?.name !== name || typeof record.turnId !== 'string' || (turnId !== undefined && record.turnId !== turnId) || typeof record.ok !== 'boolean') return null
      return {...record, status:record.ok ? 'idle' : 'failed', reason:'matched'}
    },
  }
}
