"""Shared app-server fixture. All model work is local, deterministic JSON."""
import json
import os
import sys
import threading
from pathlib import Path

home = Path(sys.argv[1])
(home / 'pids.json').write_text(json.dumps([os.getppid(), os.getpid()]))
output = threading.Lock()
state = threading.RLock()
threads = {}
active = {}
permissions = {}
deferred_rejections = {}
sequence = 0
last_turns = {}
wide = len(sys.argv) > 2 and sys.argv[2] == 'wide'
thread_timeout = len(sys.argv) > 2 and sys.argv[2] == 'thread-timeout'

def send(frame):
    with output:
        print(json.dumps(frame), flush=True)

def notification(method, thread, turn_id, **extra):
    send({'method': method, 'params': {'threadId': thread, 'turnId': turn_id, **extra}})

def finish(thread, status='completed', text='done'):
    with state:
        item = active.pop(thread, None)
        if item is None:
            return
        turn = item['turn']
        last_turns[thread] = turn
        if status == 'completed':
            notification('item/completed', thread, turn,
                item={'type': 'agentMessage', 'id': 'message-' + turn, 'text': text, 'phase': 'final_answer'})
            notification('thread/tokenUsage/updated', thread, turn,
                tokenUsage={'last': {'inputTokens': 10, 'outputTokens': 2, 'cachedInputTokens': 1, 'totalTokens': 12}, 'modelContextWindow': 1000})
        notification('turn/completed', thread, turn, turn={'id': turn, 'status': status, 'error': None})

# File-controlled release lets another session finish naturally while the host
# is retiring. No new turn/API call is needed to release an already-running one.
def release():
    wait = threading.Event()
    auto_sent = False
    while not wait.wait(0.01):
        if (home / 'reject-ack').exists():
            with state:
                rejected = list(deferred_rejections.values())
                deferred_rejections.clear()
            for ident in rejected:
                send({'id': ident, 'error': {'code': -32600, 'message': 'turn start rejected'}})
        if not auto_sent and (home / 'autoturn').exists():
            thread = (home / 'autoturn').read_text()
            auto_sent = True
            with state:
                active[thread] = {'turn': 'server-auto-turn', 'text': 'auto', 'mode': 'auto'}
            notification('turn/started', thread, 'server-auto-turn', turn={'id': 'server-auto-turn', 'status': 'inProgress'})
        if (home / 'terminal').exists():
            with state:
                terminal = [thread for thread, item in active.items() if item['mode'] == 'permit-terminal']
            for thread in terminal:
                finish(thread, text='terminal before permission')
        retry_terminal = home / 'retry-terminal'
        if retry_terminal.exists():
            retry_terminal.unlink()
            with state:
                failed = [thread for thread, item in active.items() if item['mode'] == 'retry-failure']
            for thread in failed:
                finish(thread, status='failed')
        if (home / 'release').exists():
            with state:
                held = [thread for thread, item in active.items() if item['mode'] == 'hold']
            for thread in held:
                finish(thread, text='released')
            return
threading.Thread(target=release, daemon=True).start()

for line in sys.stdin:
    frame = json.loads(line)
    with (home / 'messages.jsonl').open('a') as stream:
        stream.write(json.dumps(frame) + '\n')
    method = frame.get('method')
    params = frame.get('params', {})
    if method == 'initialize':
        send({'id': frame['id'], 'result': {'userAgent': 'fixture'}})
    elif method == 'initialized':
        continue
    elif method in ('thread/start', 'thread/resume', 'thread/fork'):
        if thread_timeout:
            continue
        if method == 'thread/resume' and params['threadId'] == 'missing-resume':
            send({'id': frame['id'], 'error': {'code': -32600, 'message': 'no rollout found for thread id missing-resume'}})
            continue
        if method == 'thread/resume' and params['threadId'].startswith('busy-writer'):
            source = params['threadId']
            send({'id': frame['id'], 'error': {'code': -32600, 'message': f'thread {source} already has an active writer'}})
            continue
        if method == 'thread/fork' and params['threadId'] == 'busy-writer-reject':
            send({'id': frame['id'], 'error': {'code': -32600, 'message': 'cannot copy this thread'}})
            continue
        if method == 'thread/fork' and params['threadId'] == 'busy-writer-hold':
            (home / 'fork-pending').write_text('pending')
            while not (home / 'fork-continue').exists():
                threading.Event().wait(0.01)
        sequence += 1
        thread = params.get('threadId', 'native-thread-' + str(sequence))
        if method == 'thread/fork' and thread != 'busy-writer-same':
            thread = 'native-fork-' + str(sequence)
        kind = {'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess'}[params['sandbox']]
        if wide:
            kind = 'dangerFullAccess'
        sandbox = {'type': kind}
        if kind == 'workspaceWrite':
            sandbox.update(networkAccess=True, writableRoots=[str(home / 'owner-root')])
        threads[thread] = params
        cwd = str(home / 'foreign') if len(sys.argv) > 2 and sys.argv[2] == 'wrong-cwd' else params['cwd']
        send({'id': frame['id'], 'result': {'thread': {'id': thread}, 'cwd': cwd, 'model': params.get('model', 'fixture-model'), 'sandbox': sandbox, 'approvalPolicy': params['approvalPolicy']}})
    # This protocol-only worker does not launch a memory helper. Actual helper
    # IO/readiness/lifetime qualification is in codex_memory.py.
    elif method == 'mcpServerStatus/list' and threads.get(params.get('threadId'), {}).get('config', {}).get('mcp_servers', {}).get('pult_memory'):
        assert params['serverName'] == 'pult_memory' and params['limit'] == 1
        server = threads[params['threadId']]['config']['mcp_servers']['pult_memory']
        assert Path(server['command']).name == 'pult-memory-mcp'
        assert server['args'][0] == '--home' and server['args'][-1] == '--codex-bridge'
        assert list(server['env']) == ['PULT_CODEX_MEMORY_KEY']
        send({'id':frame['id'],'result':{'data':[{'name':'pult_memory','runtimeStatus':'connected','serverInfo':{'name':'pult-memory'},'toolsError':None,'tools':{name:{} for name in ('memory_catalog','memory_list','memory_search','memory_get','memory_propose')}}],'nextCursor':None}})
    elif method == 'skills/list':
        target = params['cwds'][0]
        send({'id': frame['id'], 'result': {'data': [
            {'cwd': target, 'skills': [
                {'name':'fixture-skill','enabled':True,'description':'(fixture) Local skill (project)','pluginId':'fixture'},
                {'name':'unlisted','enabled':False},
                {'name':'fixture-skill','enabled':True,'description':'Duplicate'},
            ]},
            {'cwd': '/different-project', 'skills': [{'name':'wrong-project','enabled':True}]},
        ]}})
    elif method == 'config/read':
        send({'id': frame['id'], 'result': {'config': {'sandbox_workspace_write': {'network_access': True, 'writable_roots': [str(home / 'owner-root')], 'exclude_slash_tmp': True}}}})
    elif method == 'turn/start':
        sequence += 1
        thread = params['threadId']
        turn = 'native-turn-' + str(sequence)
        text = next((item['text'] for item in params['input'] if item['type'] == 'text'), '')
        behavior = 'retry-failure' if text == 'Which color?\nFail' else text.split(' ', 1)[0]
        if behavior == 'reuse-native-id':
            turn = last_turns[thread]
        if behavior in ('late', 'background-next') and thread in last_turns:
            old = last_turns[thread]
            notification('turn/started', thread, old, turn={'id': old, 'status': 'inProgress'})
            notification('item/completed', thread, old, item={'type': 'agentMessage', 'id': 'old-' + old, 'text': 'STALE_SECRET'})
            notification('turn/completed', thread, old, turn={'id': old, 'status': 'completed'})
            notification('brand/new/unknown', thread, turn, text='UNKNOWN_SECRET')
            if behavior == 'background-next':
                send({'id': 'stale-background-request-' + old, 'method': 'item/commandExecution/requestApproval', 'params': {'threadId': thread, 'turnId': old, 'itemId': 'stale-background-item', 'command': 'true'}})
        with state:
            active[thread] = {'turn': turn, 'text': text, 'mode': behavior}
        if behavior == 'lost-ack':
            os._exit(7)
        if behavior == 'unknown':
            continue
        notification('turn/started', thread, turn, turn={'id': turn, 'status': 'inProgress'})
        if behavior == 'early':
            finish(thread, text='early text')
        if behavior == 'early-permit-reject':
            ident = 'early-permit-' + turn
            permissions[ident] = thread
            with state:
                deferred_rejections[thread] = frame['id']
            send({'id': ident, 'method': 'item/commandExecution/requestApproval', 'params': {'threadId': thread, 'turnId': turn, 'itemId': 'tool-' + turn, 'command': 'true'}})
            (home / 'early-permit').write_text('sent')
            continue
        if behavior not in ('cancel-start', 'background-before-ack'):
            send({'id': frame['id'], 'result': {'turn': {'id': turn + '-conflict' if behavior == 'conflict' else turn, 'status': 'inProgress'}}})
        if behavior == 'storm':
            for retry in range(1, 4):
                notification('error', thread, turn, error={'message': 'Reconnecting ' + str(retry), 'codexErrorInfo': {'responseStreamDisconnected': {}}}, willRetry=True)
            continue
        if behavior in ('ask-active', 'ask-completed'):
            notification('item/completed', thread, turn,
                item={'type': 'agentMessage', 'id': 'question-' + turn, 'text': 'Which color?',
                      'questions': [{'title': 'Which color?', 'options': ['Blue', 'Green']}]})
            if behavior == 'ask-completed':
                finish(thread)
            continue
        if behavior in ('hold', 'never-interrupt', 'cancel-start', 'early', 'retry-failure'):
            continue
        if behavior in ('permit', 'permit-terminal'):
            ident = 'permit-' + turn
            permissions[ident] = thread
            send({'id': ident, 'method': 'item/commandExecution/requestApproval', 'params': {'threadId': thread, 'turnId': turn, 'itemId': 'tool-' + turn, 'command': 'true'}})
        elif behavior in ('subagent', 'subagent-open', 'subagent-unmatched', 'subagent-nested', 'subagent-open-wait', 'subagent-nested-complete'):
            child = 'child-' + turn
            child_turn = 'turn-' + child
            activity = {'type': 'subAgentActivity', 'id': 'spawn-' + turn,
                        'kind': 'started', 'agentThreadId': child, 'agentPath': '/root/checker'}
            notification('item/started', thread, turn, item=activity)
            notification('item/completed', thread, turn, item=activity)
            notification('turn/started', child, child_turn, turn={'id': child_turn, 'status': 'inProgress'})
            if behavior in ('subagent-nested', 'subagent-nested-complete'):
                grandchild = 'nested-' + turn
                grandchild_turn = 'native-' + grandchild
                nested = {**activity, 'id': 'spawn-' + grandchild,
                          'agentThreadId': grandchild, 'agentPath': '/root/checker/leaf'}
                notification('item/started', child, child_turn, item=nested)
                notification('turn/started', grandchild, grandchild_turn,
                    turn={'id':grandchild_turn,'status':'inProgress'})
                if behavior == 'subagent-nested-complete':
                    wait_child = {'type':'collabAgentToolCall','id':'wait-'+child,'tool':'wait',
                                  'status':'inProgress','senderThreadId':child,'receiverThreadIds':[grandchild]}
                    notification('item/started', child, child_turn, item=wait_child)
                    notification('item/completed', grandchild, grandchild_turn,
                        item={'type':'agentMessage','id':'answer-'+grandchild,'text':'grandchild result'})
                    notification('turn/completed', grandchild, grandchild_turn,
                        turn={'id':grandchild_turn,'status':'completed'})
                    notification('item/completed', child, child_turn,
                        item={**nested,'id':'finish-'+grandchild,'kind':'completed'})
                    notification('item/completed', child, child_turn,
                        item={**wait_child,'status':'completed'})
            wait_item = {'type': 'collabAgentToolCall', 'id': 'wait-' + turn, 'tool': 'wait',
                         'status': 'inProgress', 'senderThreadId': thread, 'receiverThreadIds': []}
            notification('item/started', thread, turn, item=wait_item)
            completion = {**activity, 'id': 'close-' + turn, 'kind': 'completed'}
            notification('item/started', thread, turn, item=completion)
            if behavior != 'subagent-open':
                item_id = 'child-answer-' + turn
                notification('item/agentMessage/delta', child, child_turn + '-stale',
                    itemId=item_id, delta='wrong native turn')
                notification('item/agentMessage/delta', child, child_turn,
                    itemId=item_id, delta='child-only ')
                for _ in range(2):
                    notification('item/completed', child, child_turn,
                        item={'type': 'agentMessage', 'id': item_id, 'text': 'child-only text',
                              'questions': [{'title': 'child-only question'}], 'phase': 'final_answer'})
                notification('turn/completed', child, child_turn, turn={'id': child_turn, 'status': 'completed'})
                notification('item/agentMessage/delta', child, child_turn,
                    itemId='after-child-terminal', delta='text after child terminal')
                if behavior == 'subagent-unmatched':
                    completion['agentThreadId'] = 'unrelated-' + turn
                notification('item/completed', thread, turn, item=completion)
                if behavior != 'subagent-open-wait':
                    notification('item/completed', thread, turn, item={**wait_item, 'status': 'completed'})
            finish(thread, text='parent final')
        elif behavior in ('background-drain', 'background-next', 'background-before-ack'):
            child = 'late-child-' + turn
            child_turn = 'late-turn-' + turn
            node = {'type': 'subAgentActivity', 'id': 'spawn-' + turn,
                    'kind': 'started', 'agentThreadId': child, 'agentPath': '/root/checker'}
            command = {'type': 'commandExecution', 'id': 'late-command-' + turn,
                       'command': 'fixture command', 'cwd': str(home), 'status': 'inProgress'}
            notification('item/started', thread, turn, item=node)
            notification('turn/started', child, child_turn, turn={'id': child_turn, 'status': 'inProgress'})
            notification('item/started', thread, turn, item=command)
            finish(thread, text='parent final')
            if behavior == 'background-before-ack':
                send({'id': frame['id'], 'result': {'turn': {'id': turn, 'status': 'inProgress'}}})
            release = 'finish-second-background' if behavior == 'background-next' else 'finish-background'
            def drain_background(parent, outer_turn, child, native, node, command, release):
                wait = threading.Event()
                while not (home / release).exists():
                    wait.wait(0.01)
                notification('item/completed', child, native,
                    item={'type': 'agentMessage', 'id': 'late-answer-' + outer_turn, 'text': 'background child text'})
                notification('turn/completed', child, native, turn={'id': native, 'status': 'completed'})
                notification('item/completed', parent, outer_turn,
                    item={**node, 'id': 'end-' + outer_turn, 'kind': 'completed'})
                notification('item/completed', parent, outer_turn,
                    item={**command, 'status': 'completed', 'exitCode': 0})
            threading.Thread(target=drain_background, args=(thread, turn, child, child_turn, node, command, release), daemon=True).start()
        elif behavior == 'background':
            notification('item/started', thread, turn, item={'type': 'commandExecution', 'id': 'background-' + turn, 'command': 'background', 'cwd': str(home)})
            finish(thread, text='unsupported background')
        else:
            finish(thread)
    elif method == 'turn/steer':
        thread = params['threadId']
        with state:
            item = active.get(thread)
        text = next((item['text'] for item in params['input'] if item['type'] == 'text'), '')
        if not item or item['turn'] != params['expectedTurnId'] or text in ('reject-steer', 'Which color?\nReject'):
            send({'id': frame['id'], 'error': {'code': -32000, 'message': 'stale or rejected steering'}})
        elif text == 'Which color?\nUnknown':
            os._exit(7)
        elif text == 'unknown-steer':
            continue
        else:
            send({'id': frame['id'], 'result': {'turnId': item['turn']}})
            if text in ('complete-steer', 'Which color?\nBlue'):
                finish(thread)
    elif method == 'turn/interrupt':
        thread = params['threadId']
        send({'id': frame['id'], 'result': {}})
        with state:
            item = active.get(thread)
        if item and item['turn'] == params['turnId'] and item['mode'] != 'never-interrupt':
            finish(thread, status='interrupted')
    elif method is None:
        thread = permissions.pop(frame['id'], None)
        if thread is None:
            continue
        finish(thread, text='denied' if 'error' in frame else 'answered')
