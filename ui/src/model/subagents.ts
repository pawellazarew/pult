import type { AgentItem, ConvItem } from './conversation.js'

export interface SubagentView { key: string; item: AgentItem; parentKey: string | null; depth: number }

/** Provider tool ids are scoped by their ancestors; opening a projection never launches an agent. */
type ChildPathPart = string | { background: string }
export function subagentViews(items: readonly ConvItem[], ancestors: readonly ChildPathPart[] = []): SubagentView[] {
  return items.flatMap((item): SubagentView[] => {
    if (item.type !== 'agent') return []
    // Keep old tab/archive keys for provider agents, including ones later reported in the background.
    const segment = item.background && item.key.startsWith('bg:') ? { background: item.background.id } : item.toolUseId
    const path = [...ancestors, segment]
    return [{ key: JSON.stringify(path), item, parentKey: ancestors.length ? JSON.stringify(ancestors) : null, depth: ancestors.length }, ...subagentViews(item.items, path)]
  })
}

/** A later, richer event can attach a synthetic task to a previously independent
 * provider card. Resolve persisted paths against the current tree, including ancestors. */
export function currentSubagentKey(views: readonly SubagentView[], key: string): string {
  if (views.some(view => view.key === key)) return key
  let parts: unknown
  try { parts = JSON.parse(key) } catch { return key }
  if (!Array.isArray(parts) || !parts.length) return key
  let parentKey: string | null = null
  for (const part of parts) {
    const view = views.find(candidate => candidate.parentKey === parentKey && (
      typeof part === 'string'
        ? candidate.item.toolUseId === part && !candidate.item.key.startsWith('bg:')
        : typeof part?.background === 'string' && candidate.item.background?.id === part.background
    ))
    if (!view) return key
    parentKey = view.key
  }
  return parentKey ?? key
}

export function visibleSubagents(views: readonly SubagentView[], hidden: ReadonlySet<string>): SubagentView[] {
  return views.filter((view) => view.item.state === 'running' || !hidden.has(view.key))
}

export function archiveFinished(views: readonly SubagentView[], hidden: ReadonlySet<string>): Set<string> {
  return new Set([...hidden, ...views.filter((view) => view.item.state !== 'running').map((view) => view.key)])
}

export function parseSubagentKeys(raw: string | null): string[] {
  try {
    const data: unknown = JSON.parse(raw ?? '[]')
    return Array.isArray(data) ? [...new Set(data.filter((value): value is string => typeof value === 'string' && value.length < 4096))].slice(-500) : []
  } catch { return [] }
}
