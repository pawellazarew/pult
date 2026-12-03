import assert from 'node:assert/strict'
import { it } from 'node:test'
import { launch, waitFor } from './harness.js'

it('решение из Inbox открывает точную попытку и направляет флоу по выбранному переходу один раз', async () => {
  const h = await launch({name:'workflow-decision'})
  try {
    await h.win.locator('.app[data-conn="up"]').waitFor()
    const client = await h.client()
    const api = (method: string, path: string, body?: unknown) => client.request('flow.request', {method,path,body})
    const block = (id: string, kind: string, label: string, config = {}) =>
      ({id,kind,label,config,x:0,y:0,inputType:'any',outputType:'any'})
    const graph = {id:'decision-test',name:'Проверка патча',nodes:[
      block('start','start','Старт'), block('gate','approval','Разрешение',{question:'Принять патч?'}),
      block('ship','constant','Доставка',{value:'accepted'}), block('revise','constant','Доработка',{value:'changes'}),
    ],edges:[
      {id:'begin',from:'start',to:'gate',on:'success'}, {id:'yes',from:'gate',to:'ship',on:'true'},
      {id:'no',from:'gate',to:'revise',on:'false'},
    ]}
    const {runId} = await api('POST','/api/run',{graph,input:'commit'}) as {runId:string}
    const decisions = async () => await api('GET','/api/decisions') as Array<{waitId:string;runId:string;attemptId:string}>
    assert.ok(await waitFor(async () => (await decisions()).length === 1))
    const [item] = await decisions()
    assert.equal(item!.runId,runId)
    await h.win.getByTestId('inbox-count').filter({hasText:'1'}).waitFor()
    await h.win.getByTestId('toggle-inbox').click()
    const card = h.win.getByTestId('inbox-flow-decision')
    await card.getByText('Принять патч?',{exact:true}).waitFor()
    assert.match(await card.innerText(),/Доставка/)
    assert.match(await card.innerText(),/Доработка/)
    assert.match(await card.innerText(),new RegExp(runId.slice(0,8)))
    // The global approval shortcut must not grant an unrelated agent permission.
    const dir = h.workDir('other', {scenario:'demo-edit'})
    await client.request('agent.start',{name:'other',kind:'claude',cwd:dir})
    await client.request('agent.prompt',{name:'other',text:'Fix the rounding'})
    const permission = h.win.getByTestId('inbox').getByTestId('perm-card')
    await permission.waitFor()
    await card.getByTestId('inbox-flow-approve').press('Meta+Enter')
    assert.ok(await permission.isVisible())
    const {pending} = await client.request('perm.list',{}) as {pending:Array<{id:string}>}
    assert.equal(pending.length,1)
    await client.request('perm.resolve',{id:pending[0]!.id,decision:'deny',message:'test complete'})
    assert.equal((await decisions()).length,1)
    await h.shot('card')
    await card.getByTestId('inbox-flow-attempt').click()
    const editor = h.win.frameLocator('[data-testid="flow-workspace"]')
    assert.ok(await waitFor(async () => (await editor.locator('#attempt-picker').inputValue()) === item!.attemptId))
    if (!await card.isVisible()) await h.win.getByTestId('toggle-inbox').click()
    await card.getByTestId('inbox-flow-reject').press('Enter')
    await card.waitFor({state:'detached'})
    const read = async () => await api('GET','/api/runs/'+runId) as {status:string;output:unknown}
    assert.ok(await waitFor(async () => (await read()).status === 'succeeded'))
    assert.equal((await read()).output,'changes')
    assert.deepEqual(await api('POST','/api/decisions/resolve',{waitId:item!.waitId,runId,attemptId:item!.attemptId,approved:true}),{resolved:false})
    assert.equal((await read()).output,'changes')
  } finally { await h.close() }
})
