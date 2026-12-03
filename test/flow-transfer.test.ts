import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { it } from 'node:test'
import { connectClient } from '../dist/cli/client.js'
import { packFlowValue, unpackFlowValue, type FlowEnvelope } from '../dist/flows/transfer.js'
import { startTestDaemon, tempHome } from './helpers.js'

it('workflow library round-trips a draft larger than one RPC frame without leaving transfer files', async () => {
  const home = tempHome()
  try {
    const daemon = await startTestDaemon(home)
    try {
      const client = await connectClient(home.paths)
      try {
        const graph = {id:'large',name:'large', nodes:[], edges:[], description:'я'.repeat(700000)}
        const request = packFlowValue(home.paths.home, 'request', graph)
        assert.ok(request.transfer)
        const reply = await client.request('flow.request', {method:'PUT',path:'/api/library',envelope:true,...request}) as FlowEnvelope
        assert.ok(reply.transfer)
        assert.deepEqual(unpackFlowValue(home.paths.home, 'response', reply), graph)
        assert.deepEqual(readdirSync(join(home.paths.run,'flow-transfers')), [])
        await assert.rejects(client.request('flow.request', {method:'GET',path:'/api/library',envelope:true,transfer:'../library/large.json'}))
      } finally { client.close() }
    } finally { await daemon.stop('test') }
  } finally { home.remove() }
})
