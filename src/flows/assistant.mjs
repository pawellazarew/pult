import { randomUUID } from 'node:crypto'
import { kinds, types, validateFlow } from './engine.mjs'

const prompt = [
  'Pult workflow editor. Discuss the current graph with the user in their language. Use only the supplied JSON, without using tools or executing any steps.',
  'Return {"reply":"…"} for a question or clarification. For edits return {"reply":"…","graph":{...}} with the entire proposed graph. Preserve the graph id, unaffected fields, node/edge IDs and positions. The user previews it before applying.',
  'The graph has id, name, nodes and edges. Every node has id, kind, label, numeric x/y canvas coordinates, inputType, outputType and a config object. Give new nodes space (about 230 px horizontally). Every edge has a unique id, from, to and on. Node and edge IDs must be disjoint.',
  `Node kinds: ${kinds.join(', ')}. Port types: ${types.join(', ')}. Exactly one start. Connect compatible ports. Edge on: success, error, true, false. Condition, loop and approval have true and false routes. An error output has type object.`,
  'Node config: approval {question} asks the user in Inbox and passes the input to the true (approve) or false (reject) route; constant {value}; pick {path}; condition {path,op,value} (op equals, contains, exists or gt); loop {limit}; fail {message}; flow {flowId}; parallel {branches:[child flow IDs],wait:"all"|"first"|"firstSuccess",onBranchError:"fail"|"continue"}; model {model:sessionName,prompt}. Pass/start/end use {}. Common retry settings are retries and delayMs. Avoid inventing existing sessions or saved flow IDs; ask if needed.',
  'Messages contain the conversation, and graph is the current editable draft. A user may ask to refine a previous proposal. Do not claim a change is saved or running.',
].join('\n')

function checkDraft(graph) {
  if (typeof graph?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(graph.id) ||
      typeof graph.name !== 'string' || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    throw Error('Некорректный граф редактора')
  }
}

function checkProposal(graph, originalId) {
  checkDraft(graph)
  if (graph.id !== originalId) throw Error('Агент изменил ID потока')
  validateFlow(graph)
  const ids = new Set(graph.nodes.map(node => node.id))
  for (const node of graph.nodes) {
    if (typeof node.label !== 'string' || !Number.isFinite(node.x) || !Number.isFinite(node.y) ||
        !types.includes(node.inputType) || !types.includes(node.outputType) ||
        !node.config || typeof node.config !== 'object' || Array.isArray(node.config)) {
      throw Error('Некорректный блок редактора: ' + node.id)
    }
  }
  for (const edge of graph.edges) {
    if (ids.has(edge.id) || !['success', 'error', 'true', 'false'].includes(edge.on)) {
      throw Error('Некорректный переход редактора: ' + edge.id)
    }
  }
}

export async function askFlowAssistant(body, call, model) {
  const { graph, messages, provider = 'codex' } = body ?? {}
  checkDraft(graph)
  if (!['codex', 'claude', 'zcode'].includes(provider)) throw Error('Неизвестный провайдер')
  if (!Array.isArray(messages) || messages.at(-1)?.role !== 'user' ||
      messages.some(message => !['user', 'assistant'].includes(message?.role) ||
        typeof message.content !== 'string' || !message.content.trim())) {
    throw Error('Некорректная история чата')
  }
  const name = 'flow-' + randomUUID().replaceAll('-', '').slice(0, 24)
  await call('agent.start', { name, kind:provider, scope:'general', approval:'read-only', browser:false })
  try {
    const answer = await model({model:name, prompt}, {graph, messages}, {outputType:'object', stopOnBlocked:true})
    if (typeof answer?.reply !== 'string' || !answer.reply.trim()) throw Error('Агент вернул пустой ответ')
    if (answer.graph != null) {
      checkProposal(answer.graph, graph.id)
      return {reply:answer.reply, graph:answer.graph}
    }
    return {reply:answer.reply}
  } finally {
    await call('agent.rm', {name})
  }
}
