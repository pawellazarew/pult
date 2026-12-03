import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

export const types = ['any', 'string', 'number', 'boolean', 'object', 'array', 'null'];
export const kinds = ['start', 'end', 'pass', 'constant', 'pick', 'condition', 'loop', 'fail', 'flow', 'model', 'parallel', 'approval'];
const routes = ['success', 'error', 'true', 'false'];
const operators = ['equals', 'contains', 'exists', 'gt'];

function integer(value, fallback, max, name) {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`${name} must be an integer from 0 to ${max}`);
  return n;
}

function indexed(items, name) {
  if (!Array.isArray(items)) throw new Error(`Expected an array of ${name}`);
  const map = new Map();
  for (const item of items) {
    if (typeof item?.id !== 'string' || !item.id || map.has(item.id)) throw new Error(`Invalid or duplicate ${name} id: ${item?.id}`);
    map.set(item.id, item);
  }
  return map;
}

function checkPredicate(config, name) {
  if (!operators.includes(config.op ?? 'equals')) throw new Error(`${name}: unknown condition operator ${config.op}`);
  if (config.path != null && typeof config.path !== 'string') throw new Error(`${name}: expected a text path`);
}

export function validateFlow(graph) {
  if (typeof graph?.id !== 'string' || !graph.id) throw new Error('Missing workflow id');
  const nodes = indexed(graph.nodes, 'node');
  indexed(graph.edges, 'edge');
  if (graph.nodes.filter(n => n.kind === 'start').length !== 1) throw new Error('Workflow requires exactly one start node');
  for (const n of nodes.values()) {
    const c = n.config ?? {};
    if (!kinds.includes(n.kind)) throw new Error(`${n.id}: unknown block ${n.kind}`);
    for (const type of [n.inputType, n.outputType]) {
      if (!types.includes(type ?? 'any')) throw new Error(`${n.id}: unknown port type ${type}`);
    }
    integer(c.retries, 0, 10, n.id + ' retries');
    integer(c.delayMs, 0, 60000, n.id + ' retry delay');
    if (n.kind === 'loop') integer(c.limit, 1, 1000, n.id + ' loop limit');
    if (n.kind === 'parallel') {
      if (!Array.isArray(c.branches) || !c.branches.length || c.branches.some(id => typeof id !== 'string' || !id)) {
        throw new Error(`${n.id}: parallel requires a list of child workflow IDs`);
      }
      if (!['all', 'first', 'firstSuccess'].includes(c.wait ?? 'all')) throw new Error(`${n.id}: unknown parallel wait mode`);
      if (!['fail', 'continue'].includes(c.onBranchError ?? 'fail')) throw new Error(`${n.id}: unknown branch error policy`);
    }
    if (n.kind === 'approval' && (typeof c.question !== 'string' || !c.question.trim())) throw new Error(n.id + ': approval requires a question');
    if (n.kind === 'condition') checkPredicate(c, n.id);
  }
  for (const edge of graph.edges) {
    const from = nodes.get(edge.from), to = nodes.get(edge.to);
    if (!from || !to) throw new Error(`${edge.id}: missing edge endpoint`);
    const on = edge.on ?? 'success';
    if (!routes.includes(on)) throw new Error(`${edge.id}: unknown route ${on}`);
    if (edge.condition != null) checkPredicate(edge.condition, edge.id);
    if (edge.path != null && typeof edge.path !== 'string') throw new Error(`${edge.id}: expected a text path`);
    if (edge.priority != null && !Number.isFinite(edge.priority)) throw new Error(`${edge.id}: expected numeric priority`);
    if (edge.enabled === false) continue;
    if ((from.kind === 'end' && on !== 'error') || to.kind === 'start') throw new Error(`${edge.id}: invalid start/end connection`);
    if (['true','false'].includes(on) && !['condition','loop','approval'].includes(from.kind)) throw new Error(`${edge.id}: block has no ${on} route`);
    const output = on === 'error' ? 'object' : from.outputType ?? 'any';
    const input = to.inputType ?? 'any';
    if (!edge.path && input !== 'any' && output !== 'any' && input !== output) {
      throw new Error(`${edge.id} (${from.id} → ${to.id}): incompatible ports ${output} → ${input}`);
    }
  }
  return true;
}

function lookup(value, path) {
  if (!path) return value;
  for (const key of path.split('.')) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

function matches(value, config) {
  const found = lookup(value, config.path);
  switch (config.op ?? 'equals') {
    case 'exists': return found !== undefined;
    case 'equals': return isDeepStrictEqual(found, config.value);
    case 'gt': return typeof found === 'number' && typeof config.value === 'number' && found > config.value;
    case 'contains': return Array.isArray(found) ? found.some(item => isDeepStrictEqual(item, config.value))
      : typeof found === 'string' && typeof config.value === 'string' && found.includes(config.value);
  }
}

function requireType(value, type = 'any', port) {
  const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (value === undefined || (type !== 'any' && type !== actual)) throw new Error(`${port}: expected ${type}, received ${actual}`);
}

export async function runFlow(graph, input, options = {}) {
  const library = indexed(options.flows ?? [], 'workflow');
  let steps = 0;

  async function executeParallel(config, value, ancestors, parentSignal, parentBranch, parentAttempt) {
    const stop = new AbortController();
    const signal = parentSignal ? AbortSignal.any([parentSignal, stop.signal]) : stop.signal;
    const wait = config.wait ?? 'all';
    const tolerate = wait !== 'firstSuccess' && config.onBranchError === 'continue';
    const branches = config.branches.map(async (id, index) => {
      try {
        const child = library.get(id);
        if (!child) throw new Error(`Unknown workflow ${id}`);
        const branch = {branchIndex: index, branchFlowId: id, branchLabel: child.name || id,
          branchPath: [...(parentBranch?.branchPath ?? []), index]};
        const result = await execute(child, structuredClone(value), ancestors, signal, branch, parentAttempt + "/" + index + "/");
        return tolerate ? {ok: true, value: result} : result;
      } catch (error) {
        signal.throwIfAborted();
        if (!tolerate) throw error;
        return {ok: false, error: error instanceof Error ? error.message : String(error)};
      }
    });
    try {
      if (wait === 'first') return await Promise.race(branches);
      if (wait === 'firstSuccess') {
        try {
          return await Promise.any(branches);
        } catch (error) {
          signal.throwIfAborted();
          throw new Error('All parallel branches failed: ' + error.errors.map((e, index) =>
            `[${index + 1}] ${config.branches[index]}: ${e.message ?? e}`).join('; '));
        }
      }
      return await Promise.all(branches);
    } finally {
      stop.abort(new DOMException('Parallel branch cancelled', 'AbortError'));
      // Finish cancellation and flush its journal before the parent advances or retries.
      await Promise.allSettled(branches);
    }
  }

  async function execute(flow, initial, ancestors, signal, branch, prefix = '') {
    validateFlow(flow);
    if (ancestors.includes(flow.id) || ancestors.length > 32) throw new Error(`Recursive or excessively nested workflow: ${flow.id}`);
    const emit = event => options.onEvent?.({ time: new Date().toISOString(), flowId: flow.id, depth: ancestors.length, ...branch, ...event });
    const nodes = indexed(flow.nodes, 'node');
    const outgoing = new Map();
    for (const edge of flow.edges.filter(e => e.enabled !== false).sort((a,b) => (a.priority ?? 0) - (b.priority ?? 0))) {
      if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
      outgoing.get(edge.from).push(edge);
    }
    function transitions(nodeId, route, output) {
      return (outgoing.get(nodeId) ?? []).filter(edge => {
        const on = edge.on ?? 'success';
        return (on === route || (route !== 'error' && on === 'success')) && (!edge.condition || matches(output, edge.condition));
      });
    }
    const start = flow.nodes.find(n => n.kind === 'start');
    const pending = [{ node: start, value: initial, loops: new Map() }];
    const results = [];

    let activeAttempt, visit = 0;
    try {
      while (pending.length) {
        activeAttempt = undefined;
        visit++;
        signal?.throwIfAborted();
        const { node, value, loops } = pending.pop();
        const c = node.config ?? {};
        if (++steps > 4096) {
          await emit({nodeId: node.id, attemptId: prefix + visit + ".1", attempt: 1, input: value, status: 'failed', message: 'Workflow exceeded 4096 steps'});
          throw new Error(`${flow.id}/${node.id}: workflow exceeded 4096 steps`);
        }
        let route = 'success', output, failure;
        for (let attempt = 1; attempt <= (c.retries ?? 0) + 1; attempt++) {
          activeAttempt = { nodeId: node.id, attempt, attemptId: prefix + visit + "." + attempt };
          await emit({ ...activeAttempt, status: 'running', input: value });
          try {
            signal?.throwIfAborted();
            requireType(value, node.inputType, 'input');
            output = value;
            switch (node.kind) {
              case 'constant': output = c.value; break;
              case 'pick': output = lookup(value, c.path); break;
              case 'approval': {
                if (!options.approval) throw new Error('No approval handler configured');
                const targets = on => transitions(node.id, on, value).map(edge => nodes.get(edge.to).label || edge.to);
                const decision = await options.approval({
                  flowId: flow.id, nodeLabel: node.label || node.id, ...branch, depth: ancestors.length,
                  ...activeAttempt, question: c.question, approveTargets: targets('true'), rejectTargets: targets('false'),
                }, signal);
                if (typeof decision !== 'boolean') throw new Error('Expected an approval decision');
                route = String(decision);
                break;
              }
              case 'condition': route = String(matches(value, c)); break;
              case 'loop': {
                const visit = (loops.get(node.id) ?? 0) + 1;
                route = String(visit <= (c.limit ?? 1));
                loops.set(node.id, route === 'true' ? visit : 0);
                break;
              }
              case 'fail': throw new Error(c.message || 'Explicit failure');
              case 'flow': {
                const child = library.get(c.flowId);
                if (!child) throw new Error(`Unknown workflow ${c.flowId}`);
                output = await execute(child, value, [...ancestors, flow.id], signal, branch, activeAttempt.attemptId + "/");
                break;
              }
              case 'parallel':
                {
                  const run = () => executeParallel(c, value, [...ancestors, flow.id], signal, branch, activeAttempt.attemptId);
                  output = options.parallel ? await options.parallel(activeAttempt, c, run) : await run();
                }
                break;
              case 'model':
                if (!options.model) throw new Error('No model provider configured');
                output = await options.model(c, value, {signal, ...branch, flowId: flow.id, depth: ancestors.length, outputType: node.outputType ?? 'any', ...activeAttempt});
                break;
            }
            signal?.throwIfAborted();
            requireType(output, node.outputType, 'output');
          } catch (error) {
            signal?.throwIfAborted();
            const message = error instanceof Error ? error.message : String(error);
            if (attempt <= (c.retries ?? 0)) {
              await emit({ ...activeAttempt, status: 'retrying', message });
              if (c.delayMs) await sleep(c.delayMs, undefined, {signal});
              continue;
            }
            failure = new Error(`${flow.id}/${node.id}: ${message}`, { cause: error });
            output = { message, nodeId: node.id, flowId: flow.id, attempt };
            route = 'error';
            await emit({...activeAttempt, status: 'failed', route, message});
            break;
          }
          await emit({...activeAttempt, status: 'succeeded', output, route});
          break;
        }

        const edges = transitions(node.id, route, output);
        if (!edges.length) {
          if (failure) throw failure;
          results.push(output);
          continue;
        }
        const next = [];
        for (const edge of edges) {
          const forwarded = lookup(output, edge.path);
          if (forwarded === undefined) {
            const message = `Missing value at ${edge.path}`;
            await emit({...activeAttempt, route, edgeId: edge.id, status: 'failed', message});
            throw new Error(`${flow.id}/${edge.id}: ${message}`);
          }
          await emit({...activeAttempt, route, edgeId: edge.id, status: 'traversed'});
          next.push({ node: nodes.get(edge.to), value: forwarded, loops: new Map(loops) });
        }
        pending.push(...next.reverse());
      }
    } catch (error) {
      if (signal?.aborted && activeAttempt) await emit({...activeAttempt, status: 'cancelled', message: signal.reason?.message ?? 'Cancelled'});
      throw error;
    }
    return results.length === 1 ? results[0] : results;
  }
  return execute(graph, input, [], options.signal);
}
