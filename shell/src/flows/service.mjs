// Local to the Electron main process. Journal every transition before the next node runs.
import { mkdirSync, existsSync, readFileSync, readdirSync, writeFileSync, appendFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { runFlow } from './engine.mjs'
import { askFlowAssistant } from './assistant.mjs'

const safeId = /^[a-zA-Z0-9_-]{1,100}$/
export function createFlowService(home, call) {
  const root = join(home, 'flows')
  const library = join(root, 'library')
  const runs = join(root, 'runs')
  for (const dir of [library, runs]) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const active = new Set()
  const read = file => JSON.parse(readFileSync(file, 'utf8'))
  const list = () => readdirSync(library).filter(f => f.endsWith('.json')).map(f => read(join(library, f)))
  function save(file, value) {
    const tmp = file + '.' + randomUUID() + '.tmp'
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
    renameSync(tmp, file)
  }
  function summary(id) {
    const state = read(join(runs, id + '.json'))
    if (state.status === 'running' && !active.has(id)) {
      state.status = 'failed'
      state.error = 'Пульт завершился во время выполнения'
      state.finishedAt = new Date().toISOString()
      save(join(runs, id + '.json'), state)
    }
    return state
  }
  async function model(config, input, context, onEvent) {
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
    const started = await call('agent.prompt', { name, text })
    if (typeof started?.turnId !== 'string' || !started.turnId) throw Error(`${name}: демон не вернул ID хода`)
    const turnId = started.turnId
    const {signal, branchIndex, branchFlowId, branchLabel, branchPath} = context
    const turn = {flowId:context.flowId, nodeId:context.nodeId, attempt:context.attempt, attemptId:context.attemptId,
      depth:context.depth, session:name, turnId, branchIndex, branchFlowId, branchLabel, branchPath}
    const log = (status, message) => onEvent?.({...turn,time:new Date().toISOString(),status,message})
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
      reply = await Promise.race([call('agent.wait',{name,until,timeoutMs:600000}),cancelled])
      signal?.throwIfAborted()
    } catch (error) {
      if (signal?.aborted) {
        try {
          const stopped = await call('agent.stop',{name,turnId})
          log('cancelled', stopped?.stopped ? 'Ход модели остановлен' : 'Ход уже завершён или сменился')
        } catch (stopError) {
          log('cancelled', `Не удалось подтвердить остановку хода ${turnId}: ${stopError.message}`)
        }
      }
      throw error
    } finally {
      signal?.removeEventListener('abort',cancelWait)
    }
    if (reply.reason === 'timeout') throw Error(`${name}: истекло время ожидания хода ${turnId} (${reply.status})`)
    if (context.stopOnBlocked && ['blocked_permission','blocked_question'].includes(reply.status)) {
      throw Error('Агенту требуется уточнение или разрешение. Уточните поручение в чате потока.')
    }
    if (reply.turnId !== turnId) throw Error(`${name}: ожидали ход ${turnId}, получен ${reply.turnId ?? 'ответ без ID'}`)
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
  return async function request(method, path, body) {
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
      const state = { runId, graphId:graph.id, graphName:graph.name, time:new Date().toISOString(), status:'running' }
      writeFileSync(journal, '', {mode:0o600})
      save(file,state)
      active.add(runId)
      const onEvent = event => {
        const source = graphs.get(event.flowId)
        const nodeLabel = source?.nodes.find(node => node.id === event.nodeId)?.label
        const edgeLabel = source?.edges.find(edge => edge.id === event.edgeId)?.label
        appendFileSync(journal, JSON.stringify({...event, nodeLabel, edgeLabel}) + '\n')
      }
      const finish = async () => {
        try {
          state.output = await runFlow(graph,input,{flows,model:(c,v,ctx)=>model(c,v,ctx,onEvent),onEvent})
          state.status = 'succeeded'
        } catch (error) { state.status = 'failed'; state.error = error.message }
        finally {
          state.finishedAt = new Date().toISOString()
          try { save(file,state) } finally { active.delete(runId) }
        }
      }
      void finish().catch(console.error)
      return {runId}
    }
    throw Error('Неизвестная операция флоу')
  }
}
