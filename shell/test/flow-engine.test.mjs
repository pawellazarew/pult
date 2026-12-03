import test from 'node:test';
import assert from 'node:assert/strict';
import { runFlow, validateFlow } from '../../src/flows/engine.mjs';

const block = (id, kind, config = {}, inputType = 'any', outputType = 'any') => ({id, kind, config, inputType, outputType});
const edge = (from, to, on = 'success', extra = {}) => ({id: from + '-' + to + '-' + on, from, to, on, ...extra});
const graph = (nodes, edges, id = 'main') => ({id, nodes: [block('start','start'), ...nodes], edges});

test('model retries preserve payload and explain each attempt', async () => {
  const flow = graph([block('model','model',{retries: 1},'string','number')], [edge('start','model')]);
  const events = [];
  let calls = 0;
  const output = await runFlow(flow, 'hello', {onEvent: e => events.push(e), model: async (_, input) => {
    assert.equal(input, 'hello');
    if (!calls++) throw Error('upstream unavailable');
    return 3;
  }});
  assert.equal(output, 3);
  assert.equal(events.find(e => e.status === 'retrying').message, 'upstream unavailable');
  assert.deepEqual(events.filter(e => e.nodeId === 'model').map(e => e.status), ['running','retrying','running','succeeded']);
});

test('error outlet gets structured data, output type failure stays visible', async () => {
  const flow = graph([block('bad','constant',{value: 7},'any','string'), block('end','end',{},'string')],
    [edge('start','bad'), edge('bad','end','error',{path:'message'})]);
  assert.match(await runFlow(flow, null), /expected string, received number/);
  flow.edges.pop();
  await assert.rejects(runFlow(flow, null), /main\/bad: output/);
});

test('bounded loop returns payload through false after three iterations', async () => {
  const flow = graph([block('each','loop',{limit:3}),block('add','model'),block('end','end')],
    [edge('start','each'),edge('each','add','true'),edge('add','each'),edge('each','end','false')]);
  assert.equal(await runFlow(flow, 1, {model: (_, n) => n + 1}), 4);
});

test('parent passes typed value through nested condition, selected field and edge filter', async () => {
  const child = graph([block('ok','condition',{path:'enabled',op:'equals',value:true}),block('end','end',{},'number')],
    [edge('start','ok'),edge('ok','end','true',{path:'count', condition:{path:'count',op:'gt',value:0}})], 'test');
  const parent = graph([block('call','flow',{flowId:'test'},'object','number')],[edge('start','call')]);
  const events = [];
  assert.equal(await runFlow(parent, {enabled:true,count:9}, {flows:[child],onEvent:e=>events.push(e)}),9);
  assert.ok(events.some(e => e.flowId === 'test' && e.depth === 1 && e.nodeId === 'end'));
});

test('invalid edges, recursion and excessive retries are diagnosable', async () => {
  const flow = graph([block('s','constant',{value:''},'any','string'),block('n','end',{},'number')], [edge('start','s'),edge('s','n')]);
  assert.throws(()=>validateFlow(flow), /incompatible ports/);
  const recursive = graph([block('call','flow',{flowId:'main'})],[edge('start','call')]);
  await assert.rejects(runFlow(recursive,null,{flows:[recursive]}), /Recursive/);
  recursive.nodes[1].config.retries = 11;
  assert.throws(()=>validateFlow(recursive), /retries/);
});

test('enabled matching fanout branches execute in priority order', async () => {
  const flow = graph([block('a','constant',{value:'A'}),block('b','constant',{value:'B'}),block('c','fail')],
    [edge('start','a'),edge('start','b','success',{priority:-1}),edge('start','c','success',{enabled:false})]);
  assert.deepEqual(await runFlow(flow,null), ['B','A']);
});

function parallel(config) {
  return graph([block('parallel','parallel',config)], [edge('start','parallel')]);
}
function child(id, kind = 'model') {
  return {...graph([block('work',kind,{model:id,message:id})], [edge('start','work')], id), name:id.toUpperCase()};
}

test('parallel starts repeated children concurrently and joins in declared order', async () => {
  const resolvers = [];
  const allStarted = Promise.withResolvers();
  const events = [];
  const done = runFlow(parallel({branches:['a','a']}), 'payload', {
    flows:[child('a')],onEvent:e=>events.push(e),
    model:(_, value, ctx) => {
      assert.equal(value,'payload');
      const output = Promise.withResolvers();
      resolvers[ctx.branchIndex] = output.resolve;
      if (resolvers.filter(Boolean).length === 2) allStarted.resolve();
      return output.promise;
    }
  });
  await allStarted.promise;
  resolvers[1](2);
  resolvers[0](1);
  assert.deepEqual(await done,[1,2]);
  assert.deepEqual(events.filter(e=>e.nodeId === 'work' && e.status === 'running').map(e=>[e.branchIndex,e.branchLabel]),[[0,'A'],[1,'A']]);
});

test('continue collects branch errors and values; firstSuccess skips failures', async () => {
  const flows = [child('broken','fail'),child('good','pass')];
  const cfg = {branches:['broken','good'],onBranchError:'continue'};
  assert.deepEqual(await runFlow(parallel(cfg), 7, {flows}), [{ok:false,error:'broken/work: broken'},{ok:true,value:7}]);
  assert.equal(await runFlow(parallel({...cfg,wait:'firstSuccess'}), 7, {flows}), 7);
  const failed = parallel({...cfg,branches:['broken','broken'],wait:'firstSuccess'});
  failed.nodes.push(block('recover','pick',{path:'message'}));
  failed.edges.push(edge('parallel','recover','error'));
  assert.match(await runFlow(failed,7,{flows}), /\[1\].*broken.*\[2\].*broken/);
});

test('first winner and fatal error cancel active siblings before parent completion', async () => {
  for (const wait of ['first','all']) {
    const started = Promise.withResolvers();
    let cancelled = false;
    const events = [];
    const flows = [child('a'),child('b')];
    const flow = parallel({branches:['a','b'],wait});
    flow.nodes.push(block('recover','pick',{path:'message'}));
    flow.edges.push(edge('parallel','recover','error'));
    const result = await runFlow(flow,0,{flows,onEvent:e=>events.push(e),model:async (config,_,{signal})=>{
      if (config.model === 'a') {
        await started.promise;
        if (wait === 'all') throw Error('fatal');
        return 'first';
      }
      return new Promise((_,reject)=>{
        signal.addEventListener('abort',()=>{ cancelled=true; reject(signal.reason); },{once:true});
        started.resolve();
      });
    }});
    assert.equal(result,wait === 'all' ? 'a/work: fatal' : 'first');
    assert.equal(cancelled,true);
    assert.ok(events.some(e=>e.branchIndex === 1 && e.nodeId === 'work' && e.status === 'cancelled'));
  }
});

test('terminal block can route its own input type error', async () => {
  const flow = graph([block('end','end',{},'number'),block('catch','pick',{path:'message'})],
    [edge('start','end'),edge('end','catch','error')]);
  assert.match(await runFlow(flow,'text'),/expected number/);
});
