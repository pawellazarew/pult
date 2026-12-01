import type { ProviderName } from './config.js'
import { closedGuard, GuardError, parseGuardLenient, parseGuardShape, sameGuard } from './guard.js'
import type { GuardRule } from './guard.js'

const PROVIDERS: readonly ProviderName[] = ['claude', 'codex', 'opencode', 'zcode']

export type ModelGuards = Partial<Record<ProviderName, Record<string, GuardRule>>>
export const MAX_MODEL_GUARDS = 64
export const MAX_GUARD_MODEL_ID_BYTES = 256
export const ANY_MODEL = '*'
const INVALID_ID = /[\u0000-\u0020\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u

export function isGuardModelId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id !== ANY_MODEL && id === id.trim()
    && new TextEncoder().encode(id).length <= MAX_GUARD_MODEL_ID_BYTES
    && !INVALID_ID.test(id) && !['__proto__', 'constructor', 'prototype'].includes(id)
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseRules(value: unknown, rule: (v: unknown) => GuardRule): ModelGuards {
  if (!object(value)) throw new GuardError('network.modelGuards must map providers to model rules')
  const result: ModelGuards = {}
  let count = 0
  for (const [provider, models] of Object.entries(value)) {
    if (!PROVIDERS.includes(provider as ProviderName) || !object(models)) {
      throw new GuardError('network.modelGuards contains an invalid provider or model map')
    }
    const group: Record<string, GuardRule> = {}
    for (const [id, input] of Object.entries(models)) {
      if ((id !== ANY_MODEL && !isGuardModelId(id)) || ++count > MAX_MODEL_GUARDS) {
        throw new GuardError('network.modelGuards contains an invalid model ID or too many rules')
      }
      group[id] = rule(input)
    }
    if (Object.keys(group).length) result[provider as ProviderName] = group
  }
  return result
}

export function parseModelGuards(value: unknown, forExpectation = false): ModelGuards {
  return parseRules(value, (v) => {
    const rule = parseGuardShape(v, 'network.modelGuards rule')
    if (!forExpectation && rule.mode === 'allow' && !rule.countries.length) {
      throw new GuardError('network.modelGuards allow rules need at least one country')
    }
    return rule
  })
}

export function parseModelGuardsFile(value: unknown): { rules: ModelGuards; warnings: string[]; closed: boolean } {
  const warnings: string[] = []
  try {
    const rules = parseRules(value, (v) => {
      const parsed = parseGuardLenient(v)
      if (!parsed.warnings.length) return parsed.rule
      warnings.push('config.json: invalid network.modelGuards rule; model network guard is closed')
      return closedGuard()
    })
    return { rules, warnings, closed: false }
  } catch (e) {
    if (!(e instanceof GuardError)) throw e
    return { rules: {}, warnings: [`config.json: ${e.message}; network guard is closed`], closed: true }
  }
}

export function modelGuardFor(rules: ModelGuards, provider: ProviderName, model?: string): GuardRule | undefined {
  const group = rules[provider]
  return model !== undefined && group && Object.hasOwn(group, model) ? group[model] : undefined
}

export function sameModelGuards(a: ModelGuards, b: ModelGuards): boolean {
  return PROVIDERS.every((provider) => {
    const left = a[provider] ?? {}
    const right = b[provider] ?? {}
    return Object.keys(left).length === Object.keys(right).length && Object.entries(left).every(([id, rule]) => {
      const other = modelGuardFor(b, provider, id)
      return other !== undefined && sameGuard(rule, other)
    })
  })
}

export function effectiveNetworkGuard(config: { guard: GuardRule; modelGuards: ModelGuards; modelGuardsClosed: boolean }, provider: ProviderName, model?: string): { rule: GuardRule; matchRoute: boolean } {
  if (config.modelGuardsClosed) return { rule: closedGuard(), matchRoute: false }
  const override = modelGuardFor(config.modelGuards, provider, model) ?? modelGuardFor(config.modelGuards, provider, ANY_MODEL)
  return { rule: override ?? config.guard, matchRoute: override !== undefined }
}
