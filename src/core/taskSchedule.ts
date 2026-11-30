import type { ApprovalMode } from '../adapters/types.js'
import type { SessionProvider } from '../sessions/registry.js'

export type ScheduleTiming =
  | { kind: 'once'; at: number }
  | { kind: 'daily'; time: string }
  | { kind: 'weekly'; time: string; days: number[] }

export interface ScheduleInput {
  title: string
  prompt: string
  cwd: string
  provider: SessionProvider
  approval: Exclude<ApprovalMode, 'inherit'>
  timing: ScheduleTiming
}

export interface ScheduleRun {
  id: string
  at: number
  manual: boolean
  status: 'starting' | 'started' | 'missed' | 'failed' | 'interrupted'
  session?: string
  error?: string
}

export interface TaskSchedule extends ScheduleInput {
  id: string
  enabled: boolean
  nextAt: number | null
  runs: ScheduleRun[]
}
