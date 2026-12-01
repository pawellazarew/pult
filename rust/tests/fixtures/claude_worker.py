# Synthetic native Claude protocol; no model or account access.
__import__('sys').stderr.write('PULT_CLAUDE_FIXTURE_PRE_IMPORT\n')
__import__('sys').stderr.flush()
import json, os, pathlib, sys, threading, time
sys.stderr.write('PULT_CLAUDE_FIXTURE_POST_IMPORT\n')
sys.stderr.flush()
home = pathlib.Path(sys.argv[1])
mode = sys.argv[2]
args = sys.argv[3:]
sid = args[args.index('--session-id') + 1] if '--session-id' in args else args[args.index('--resume') + 1]
(home / 'provider.pid').write_text(str(os.getpid()))
def step(value):
    # Static test phases only: never native contents, paths or credentials.
    if mode == 'memory-observe':
        (home / 'fixture-step').write_text(value)
step('started')
for line in sys.stdin:
    step('input-read')
    item = json.loads(line)
    step('input-decoded')
    (home / 'input.json').write_text(json.dumps(item))
    step('input-saved')
    def emit(value):
        value['session_id'] = sid
        print(json.dumps(value), flush=True)
    reported_mode = 'acceptEdits' if mode == 'wide-mode' else 'manual'
    if mode == 'malformed-mode': reported_mode = {'mode':'manual'}
    if mode == 'control-mode': reported_mode = 'manual\x00'
    if mode == 'null-mode': reported_mode = None
    emit({'type':'system', 'subtype':'init', 'permissionMode': reported_mode})
    step('init-written')
    emit({'type':'command_lifecycle', 'command_uuid':item['uuid'], 'state':'started'})
    step('ack-written')
    if mode == 'assistant-block':
        emit({'type':'assistant', 'is_api_error_message':True, 'message':{'content':[{'type':'text','text':'Disabled Claude subscription access'}]}})
        threading.Event().wait()
    if mode == 'result-block':
        emit({'type':'result', 'is_error':True, 'terminal_reason':'api_error', 'result':'Disabled Claude subscription access', 'user_message_uuids':[item['uuid']], 'usage':{'output_tokens':17}})
        threading.Event().wait()
    if mode == 'hold':
        threading.Event().wait()
    if mode.startswith('background-'):
        emit({'type':'assistant','message':{'content':[{'type':'tool_use','name':'Agent',
            'id':'agent-tool','input':{'subagent_type':'Explore','description':'Explore fixture','run_in_background':True}}]}})
        emit({'type':'system','subtype':'background_tasks_changed','tasks':[{'task_id':'task','task_type':'local_agent'}]})
        emit({'type':'system','subtype':'task_started','task_id':'task','tool_use_id':'agent-tool','is_backgrounded':True})
        emit({'type':'user','message':{'content':[{'type':'tool_result','tool_use_id':'agent-tool','content':'Async agent launched'}]}})
        emit({'type':'result','is_error':False,'terminal_reason':'completed','result':'root result',
            'user_message_uuids':[item['uuid']], 'subagent_stats':{'started_in_background':1}})
        if mode in ('background-timeout','background-cancel'):
            threading.Event().wait()
        elif mode == 'background-autonomous':
            emit({'type':'system','subtype':'init','permissionMode':'manual'})
        else:
            while not (home / 'allow-background-finish').exists():
                time.sleep(0.01)
            emit({'type':'assistant','parent_tool_use_id':'agent-tool','message':{'content':[{'type':'text','text':'child result'}]}})
            emit({'type':'system','subtype':'background_tasks_changed','tasks':[]})
            # An empty snapshot alone does not close the subagent node.
            while not (home / 'allow-background-notice').exists():
                time.sleep(0.01)
            emit({'type':'system','subtype':'task_notification','task_id':'task',
                'tool_use_id':'agent-tool' if mode == 'background-done' else 'other-tool','status':'completed','summary':'child confirmed'})
        continue
    if mode == 'completed-only':
        emit({'type':'command_lifecycle', 'command_uuid':item['uuid'], 'state':'completed'})
    else:
        emit({'type':'result', 'is_error':False, 'terminal_reason':'completed', 'result':'fixture result', 'num_turns':1, 'user_message_uuids':[item['uuid']]})
        step('result-written')
