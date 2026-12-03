import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText } from '../bridge.js'
import { t } from '../lib/i18n.js'

export interface FlowDecision {
  waitId: string
  runId: string
  graphName: string
  flowId: string
  nodeLabel: string
  attemptId: string
  attempt: number
  branchPath?: number[]
  question: string
  approveTargets: string[]
  rejectTargets: string[]
}

declare global {
  interface Window {
    pultFlows?: { request(method: string, route: string, body?: unknown): Promise<unknown> }
  }
}

export function useFlowDecisions(online: boolean) {
  const [items, setItems] = useState<FlowDecision[]>([])
  const [listError, setListError] = useState('')
  const [resultMessage, setResultMessage] = useState('')
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const active = useRef(new Set<string>())
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    const bridge = window.pultFlows
    if (!bridge) return
    const token = ++generation.current
    try {
      const decisions = await bridge.request('GET', '/api/decisions') as FlowDecision[]
      if (token !== generation.current) return
      setItems(previous => previous.length === decisions.length && previous.every((item, index) => item.waitId === decisions[index]?.waitId) ? previous : decisions)
      setListError('')
    } catch (error) {
      if (token === generation.current) setListError(errorText(error))
    }
  }, [])

  useEffect(() => {
    if (!online) {
      setItems([])
      setListError('')
      return
    }
    let timer: ReturnType<typeof setTimeout>
    let closed = false
    async function poll() {
      await refresh()
      if (!closed) timer = setTimeout(poll, 2500)
    }
    void poll()
    return () => { closed = true; clearTimeout(timer); generation.current++ }
  }, [online, refresh])

  async function resolve(item: FlowDecision, approved: boolean) {
    const bridge = window.pultFlows
    if (!online || !bridge || active.current.has(item.waitId)) return
    active.current.add(item.waitId)
    setBusy(new Set(active.current))
    setResultMessage('')
    try {
      const {waitId, runId, attemptId} = item
      const result = await bridge.request('POST', '/api/decisions/resolve', {waitId, runId, attemptId, approved}) as {resolved: boolean}
      if (!result.resolved) setResultMessage(t('Этот шаг больше не ждёт ответа.'))
      generation.current++
      setItems(previous => previous.filter(row => row.waitId !== waitId))
    } catch (error) {
      setResultMessage(errorText(error))
    } finally {
      active.current.delete(item.waitId)
      setBusy(new Set(active.current))
    }
  }
  return {items, listError, resultMessage, busy, resolve}
}
