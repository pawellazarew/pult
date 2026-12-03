// One index per resumed run. Stable attempt paths identify repeated loop visits,
// child flows and parallel invocations independently of completion order.
function eventKey(event) {
  return JSON.stringify([event.attemptId, event.status, event.edgeId, event.effect, event.turnId])
}

export function recoveryIndex(events, graphs) {
  const keys = new Set(events.map(eventKey))
  const attempts = new Map()
  for (const event of events) {
    if (!event.attemptId) continue
    let record = attempts.get(event.attemptId)
    if (!record) attempts.set(event.attemptId, record = {})
    if (event.status === 'running') record.started = event
    if (event.status === 'waiting_decision') record.waitId = event.waitId
    if (event.status === 'decision_resolved' && record.waitId === event.waitId) record.approved = event.approved
    if (event.effect === 'dispatch') record.intent = event
    if (event.turnId && event.status === 'running') record.turn = event
    if (!event.edgeId && ['succeeded','failed','retrying'].includes(event.status)) record.done = event
  }

  // If a join already committed its result, its cancelled losers will never
  // be entered again. They need no reattachment or outcome lookup.
  const pending = [...attempts].filter(([id, record]) => {
    if (record.done) return false
    for (let split = id.indexOf('/'); split >= 0; split = id.indexOf('/',split + 1)) {
      if (attempts.get(id.slice(0,split))?.done) return false
    }
    return true
  }).map(([, record]) => record)
  return {
    has: event => keys.has(eventKey(event)),
    attempt: id => attempts.get(id),
    openTurns: () => pending.filter(record => record.intent || record.turn),
    preflight() {
      for (const record of pending) {
        const start = record.started
        const node = graphs.get(start?.flowId)?.nodes.find(n => n.id === start.nodeId)
        if (node?.kind === 'parallel' && ['first','firstSuccess'].includes(node.config?.wait))
          return 'Не зафиксирован победитель параллельных веток: ' + node.id
      }
    },
  }
}

export function knownResult(record) {
  if (record.status === 'succeeded') return record.output
  throw Error(record.message)
}
