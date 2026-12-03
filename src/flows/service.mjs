// The daemon owns the run and its durable journal, independently of any window.
import { mkdirSync, existsSync, readFileSync, readdirSync, writeFileSync, appendFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { recoveryIndex, knownResult } from './recovery.mjs'
import { runFlow } from './engine.mjs'
import { askFlowAssistant } from './assistant.mjs'

const safeId = /^[a-zA-Z0-9_-]{1,100}$/
export function createFlowService(home, call) {
  const root = join(home, 'flows')
  const library = join(root, 'library')
  const runs = join(root, 'runs')
  for (const dir of [library, runs]) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lifetime = new AbortController()
  const decisions = new Map()
  const read = file => JSON.parse(readFileSync(file, 'utf8'))
  const list = () => readdirSync(library).filter(f => f.endsWith('.json')).map(f => read(join(library, f)))
  function save(file, value) {
    const tmp = file + '.' + randomUUID() + '.tmp'
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
    renameSync(tmp, file)
  }
  const summary = id => read(join(runs, id + '.json'))
  async function model(config, input, context, onEvent, restored) {
    const name = config.model
    if (!name) throw Error('Выберите сессию Пульта для блока модели')
    const type = context.outputType
    const structured = type !== 'string' && type !== 'any'
    const text = [
      config.prompt,
      structured ? `Return a single JSON value of type ${type}, without Markdown.` : '',
      JSON.stringify(input),
    ].filter(Boolean).join('\n\n')
    context.signal?.throwIfAborted()
    const {signal, branchIndex, branchFlowId, branchLabel, branchPath} = context
    const turn = {flowId:context.flowId, nodeId:context.nodeId, attempt:context.attempt, attemptId:context.attemptId,
      depth:context.depth, session:name, branchIndex, branchFlowId, branchLabel, branchPath}
    const log = (status, message, fields) => onEvent?.({...turn,time:new Date().toISOString(),status,message,...fields})
    if (onEvent) turn.flowEffectId = restored?.turn.flowEffectId ?? randomUUID()
    if (!restored) log('running', 'Отправка поручения', {effect:'dispatch'})
    async function verifyOutcome(turnId, reason) {
      // A transport failure can mean the agent acted before the reply was lost.
      // Only a receipt bound to this dispatch allows a retry through the graph.
      if (!context.reconcile) throw Error(reason)
      let reply
      try {
        reply = await call('flow.turnOutcome',{name,turnId,flowEffectId:turn.flowEffectId})
      } catch (error) {
        reason += ': ' + error.message
      }
      signal?.throwIfAborted()
      if (!reply?.turnId || (turnId && turnId !== reply.turnId) || typeof reply.ok !== 'boolean')
        context.reconcile(reason)
      return reply
    }
    let started = restored?.turn
    let receipt = restored?.reply
    if (!started) {
      try {
        started = await call('agent.prompt', {name, text, ...(onEvent && {flowEffectId:turn.flowEffectId})})
        if (!started?.turnId || typeof started.turnId !== 'string') throw Error('демон не вернул ID хода')
      } catch (error) {
        signal?.throwIfAborted()
        receipt = await verifyOutcome(undefined, `${name}: ${error.message}`)
        started = receipt
      }
    }
    const turnId = turn.turnId = started.turnId
    let cancelWait
    const cancelled = new Promise((_, reject) => { cancelWait = () => reject(signal.reason) })
    let reply
    try {
      // A branch can lose its race while agent.prompt is still accepting the turn.
      signal?.throwIfAborted()
      signal?.addEventListener('abort',cancelWait,{once:true})
      log('running', `Сессия ${name}, ход ${turnId}`)
      // agent.wait follows the session; verify its completion ID below.
      const until = context.stopOnBlocked ? ['idle','done','blocked'] : ['idle','done']
      if (receipt && receipt.reason !== 'active') reply = receipt
      else reply = await Promise.race([call('agent.wait',{name,until,timeoutMs:600000}),cancelled])
      signal?.throwIfAborted()
    } catch (error) {
      if (signal?.aborted && !lifetime.signal.aborted && !context.recoverSignal?.aborted) {
        try {
          const stopped = await call('agent.stop',{name,turnId})
          log('cancelled', stopped?.stopped ? 'Ход модели остановлен' : 'Ход уже завершён или сменился')
        } catch (stopError) {
          log('cancelled', `Не удалось подтвердить остановку хода ${turnId}: ${stopError.message}`)
        }
      }
      signal?.throwIfAborted()
      reply = await verifyOutcome(turnId, `${name}, ход ${turnId}: ${error.message}`)
    } finally {
      signal?.removeEventListener('abort',cancelWait)
    }
    if (context.stopOnBlocked && ['blocked_permission','blocked_question'].includes(reply.status)) {
      throw Error('Агенту требуется уточнение или разрешение. Уточните поручение в чате потока.')
    }
    if (reply.reason === 'timeout')
      reply = await verifyOutcome(turnId, `${name}: истекло время ожидания хода ${turnId} (${reply.status})`)
    if (reply.turnId !== turnId || typeof reply.ok !== 'boolean')
      reply = await verifyOutcome(turnId, `${name}: ожидали ход ${turnId}, получен ${reply.turnId ?? 'ответ без ID'}`)
    if (reply.ok !== true || reply.errorCode || !['idle', 'done'].includes(reply.status)) {
      throw Error(reply.message || [name, turnId, reply.status, reply.errorCode].filter(Boolean).join(' · '))
    }
    if (!structured) return reply.text ?? ''
    try {
      return JSON.parse(reply.text)
    } catch {
      throw Error(`${name}, ход ${turnId}: модель вернула некорректный JSON для выхода ${type}`)
    }
  }
  async function request(method, path, body) {
    lifetime.signal.throwIfAborted()
    if (method === 'GET' && path === '/api/decisions')
      return Array.from(decisions.values(), entry => structuredClone(entry.card))
    if (method === 'POST' && path === '/api/decisions/resolve') {
      const entry = decisions.get(body?.waitId)
      if (!entry || entry.card.runId !== body.runId || entry.card.attemptId !== body.attemptId ||
          typeof body.approved !== 'boolean') return {resolved:false}
      entry.accept(body.approved)
      return {resolved:true}
    }
    if (method === 'POST' && path === '/api/assistant') return askFlowAssistant(body, call, model)
    if (method === 'GET' && path === '/api/library') return list()
    if (method === 'GET' && path === '/api/sessions') return (await call('agent.list', {})).sessions
    if (method === 'PUT' && path === '/api/library') {
      if (!body || !safeId.test(body.id) || typeof body.id !== 'string' || !Array.isArray(body.nodes) || !Array.isArray(body.edges)) throw Error('Некорректный граф')
      save(join(library, body.id + '.json'), body)
      return body
    }
    if (method === 'GET' && path === '/api/runs') {
      return readdirSync(runs).filter(f => f.endsWith('.json')).map(f => {
        const { output, ...info } = summary(f.slice(0,-5))
        return info
      }).sort((a,b) => b.time.localeCompare(a.time))
    }
    if (method === 'GET' && path.startsWith('/api/runs/')) {
      const id = path.slice(10)
      if (!safeId.test(id)) throw Error('Некорректный ID запуска')
      const state = summary(id)
      const lines = readFileSync(join(runs, id + '.jsonl'), 'utf8').trimEnd().split('\n')
      const events = []
      for (const line of lines) {
        if (!line) continue
        try { events.push(JSON.parse(line)) } catch {
          events.push({time:state.finishedAt || state.time, status:'failed', message:'Повреждённая запись журнала выполнения'})
        }
      }
      const snapshotFile = join(runs, id + '.snapshot')
      return existsSync(snapshotFile) ? {...state, snapshot:read(snapshotFile), events} : {...state, events}
    }
    if (method === 'POST' && path === '/api/run') {
      const {graph,input} = structuredClone(body)
      if (typeof graph?.id !== 'string' || !safeId.test(graph.id)) throw Error('Некорректный ID флоу')
      // Capture dependencies once. An edit to the library must never change the
      // recipe shown for an old run or the definition a nested step executes.
      const libraryById = new Map(list().map(flow => [flow.id, flow]))
      const graphs = new Map([[graph.id, graph]])
      for (const source of graphs.values()) {
        for (const node of Array.isArray(source.nodes) ? source.nodes : []) {
          const ids = node?.kind === 'flow' ? [node.config?.flowId]
            : node?.kind === 'parallel' && Array.isArray(node.config?.branches) ? node.config.branches : []
          for (const id of ids) {
            if (!graphs.has(id) && libraryById.has(id)) graphs.set(id, libraryById.get(id))
          }
        }
      }
      const flows = [...graphs.values()].slice(1)
      const runId = randomUUID()
      const file = join(runs, runId + '.json')
      const journal = join(runs, runId + '.jsonl')
      save(join(runs, runId + '.snapshot'), {graph, flows})
      save(join(runs, runId + '.input'), {input})
      const state = { runId, graphId:graph.id, graphName:graph.name, time:new Date().toISOString(), status:'running', recoveryVersion:1 }
      writeFileSync(journal, '', {mode:0o600})
      save(file,state)
      void execute(state).catch(console.error)
      return {runId}
    }
    throw Error('Неизвестная операция флоу')
  }

  async function execute(state) {
    const base = join(runs, state.runId)
    const abort = new AbortController()
    const signal = AbortSignal.any([lifetime.signal, abort.signal])
    const reconcile = reason => {
      signal.throwIfAborted()
      appendFileSync(base + '.jsonl', JSON.stringify({time:new Date().toISOString(), status:'needs_reconciliation', message:reason}) + '\n')
      abort.abort(Error(reason))
      throw abort.signal.reason
    }
    try {
      const {graph, flows} = read(base + '.snapshot')
      const {input} = read(base + '.input')
      const graphs = new Map([graph,...flows].map(flow => [flow.id,flow]))
      const lines = readFileSync(base + '.jsonl','utf8').trimEnd()
      const index = recoveryIndex(lines ? lines.split('\n').map(line => JSON.parse(line)) : [], graphs)
      const unknown = index.preflight()
      if (unknown) reconcile(unknown)
      for (const record of index.openTurns()) {
        const {session:name, flowEffectId} = record.intent ?? record.turn
        const turnId = record.turn?.turnId
        try {
          record.reply = await call('flow.turnOutcome',{name,turnId,flowEffectId})
        } catch (error) {
          reconcile(`Не удалось сверить ход сессии ${name}: ${error.message}`)
        }
        signal.throwIfAborted()
        if (!record.reply?.turnId || (turnId && record.reply.turnId !== turnId) ||
            (record.reply.reason !== 'active' && typeof record.reply.ok !== 'boolean'))
          reconcile(`Не удалось подтвердить результат: ${name}, шаг ${record.intent?.nodeId ?? record.turn.nodeId}, ход ${turnId ?? 'неизвестен'}`)
        record.turn ??= {...record.intent, turnId:record.reply.turnId}

      }
      const onEvent = event => {
        signal.throwIfAborted()
        if (index.has(event)) return
        const source = graphs.get(event.flowId)
        const nodeLabel = source?.nodes.find(node => node.id === event.nodeId)?.label
        const edgeLabel = source?.edges.find(edge => edge.id === event.edgeId)?.label
        const durable = event.status === 'waiting_decision' || event.status === 'decision_resolved'
        appendFileSync(base + '.jsonl', JSON.stringify({...event, nodeLabel, edgeLabel}) + '\n', {flush:durable})
      }
      const runModel = (config, value, ctx) => {
        const prior = index.attempt(ctx.attemptId)
        if (prior?.done) return knownResult(prior.done)
        return model(config,value,{...ctx, reconcile, recoverSignal:abort.signal},onEvent,prior?.turn ? prior : null)
      }
      const parallel = (ctx, config, run) => {
        const prior = index.attempt(ctx.attemptId)
        return prior?.done ? knownResult(prior.done) : run()
      }
      function approval(details, branchSignal) {
        branchSignal.throwIfAborted()
        const prior = index.attempt(details.attemptId)
        if (typeof prior?.approved === 'boolean') return prior.approved
        const waitId = prior?.waitId ?? randomUUID()
        const card = {...details, runId:state.runId, graphName:graph.name || graph.id, waitId}
        const log = (status, data) => onEvent({...card, time:new Date().toISOString(), status, ...data})
        if (!prior?.waitId) log('waiting_decision')
        return new Promise((resolve, reject) => {
          const cancel = () => {
            decisions.delete(waitId)
            reject(branchSignal.reason)
          }
          branchSignal.addEventListener('abort',cancel,{once:true})
          decisions.set(waitId, {card, accept(approved) {
            branchSignal.throwIfAborted()
            // Persist first. A crash before route selection reuses this very answer.
            log('decision_resolved', {approved})
            decisions.delete(waitId)
            branchSignal.removeEventListener('abort',cancel)
            resolve(approved)
          }})
        })
      }
      state.output = await runFlow(graph,input,{flows, signal, model:runModel, parallel, approval, onEvent})
      state.status = 'succeeded'
    } catch (error) {
      if (lifetime.signal.aborted) return
      state.status = abort.signal.aborted || error instanceof SyntaxError || error.code === 'ENOENT' ? 'needs_reconciliation' : 'failed'
      state.error = error.message
    }
    if (!lifetime.signal.aborted) {
      state.finishedAt = new Date().toISOString()
      save(base + '.json', state)
    }
  }

  for (const file of readdirSync(runs).filter(file => file.endsWith('.json'))) {
    const id = file.slice(0,-5)
    let state
    try { state = summary(id) } catch (error) { console.error(error); continue }
    if (state.status !== 'running' || state.runId !== id || !safeId.test(id)) continue
    if (state.recoveryVersion === 1) void execute(state).catch(console.error)
    else {
      state.status = 'failed'
      state.error = 'Пульт завершился во время выполнения'
      state.finishedAt = new Date().toISOString()
      save(join(runs, file), state)
    }
  }
  request.suspend = () => lifetime.abort()
  return request
}
