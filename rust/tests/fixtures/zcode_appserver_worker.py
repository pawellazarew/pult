#!/usr/bin/python3
"""Controlled native peer; never a real ZCode/account/model invocation."""
import json, os, sys, time, subprocess
from pathlib import Path
home=Path(os.environ['HOME']); mode=Path(sys.argv[0]).name.removeprefix('native-')
assert sys.argv[1:]==['app-server','--stdio']
assert 'PULT_MEMORY_KEY' not in os.environ
(home/'provider.pid').write_text(str(os.getpid()))
if mode=='descendant':
    child=subprocess.Popen([sys.executable,'-c','import signal,time;signal.signal(signal.SIGTERM,signal.SIG_IGN);time.sleep(60)'])
    (home/'descendant.pid').write_text(str(child.pid))
def proof(**v):
    with (home/'proof.jsonl').open('a') as f:f.write(json.dumps(v)+'\n')
def out(v):print(json.dumps(v,separators=(',',':')),flush=True)
def read():
    line=sys.stdin.readline()
    if not line:sys.exit(0)
    return json.loads(line)
def event(kind,payload):
    global seq
    seq+=1
    out({'method':'session/event','params':{'eventId':'event-'+str(seq),'sessionId':sid,'turnId':'native-turn','seq':seq,'timestamp':seq,'type':kind,'payload':payload}})
def wait(name):
    (home/(name+'.entered')).touch()
    while not (home/(name+'.release')).exists():time.sleep(.005)
sid=None;workspace=None;native_mode='plan';seq=0
plan_case=mode.startswith('plan-v4-'); plan_enabled=False; revision=7; plan_connection=None
while True:
    r=read(); method=r.get('method');p=r.get('params',{});proof(method=method)
    if method in ('session/create','session/resume'):
        sid=p['sessionId'];workspace=p['workspace'];native_mode=p.get('mode','plan')
        if plan_case:
            if method=='session/create':
                assert native_mode=='plan'
                native_mode='build'; plan_enabled=True; revision=0
            else:
                native_mode='guarded' if mode=='plan-v4-guarded-resume' else 'build'
                revision=0; seq=3
        servers=p['mcpServers'];assert servers and servers[0]['command'].endswith('pult-memory-mcp')
        assert servers[0]['isolation']=='session';assert isinstance(servers[0]['env'],list)
        private_key=next(e['value'] for e in servers[0]['env'] if e['name']=='PULT_MEMORY_KEY')
        if mode=='blocked-bootstrap':wait('bootstrap')
        if mode=='resume-unavailable':out({'id':r['id'],'error':{'code':-32004,'message':'unavailable'}});continue
        out({'id':'native-prefs','method':'session/requestRuntimePreferences','params':{'sessionId':sid,'scope':'runtime-materialization'}})
        reply=read();assert reply['id']=='native-prefs' and reply['result']['memoryEnabled'] is False
        proof(safe_prefs=True)
        if mode in ('official-auth', 'foreign-official-auth', 'native-018-create', 'native-018-stale-projection'):
            observed_workspace=dict(workspace)
            if mode=='foreign-official-auth':
                observed_workspace['workspaceKey']='foreign'
            out({'id':'native-official-auth','method':'interaction/requestOfficialMcpAuthHeaders','params':{
                'requestId':'official-auth:1','workspace':observed_workspace,'pluginId':'fixture-plugin',
                'mcpKey':'fixture-server','targetOrigin':'https://example.invalid'}})
            reply=read()
            assert reply=={'id':'native-official-auth','result':{'ok':False,'reason':'official_auth_unavailable'}}
            proof(official_auth_unavailable=True)
        if mode.startswith('native-018-'):
            out({'method':'startup/storageState','params':{'schemaVersion':1,'attemptId':'fixture-bootstrap','sequence':1,'databaseId':'test-db','databaseKind':'session','phase':'ready','elapsedMs':1}})
            out({'method':'session/lifecycle/changed','params':{'sessionId':sid,'state':'ready','generation':1,'revision':1,'lastError':None}})
        if plan_case and method=='session/resume':
            context_sid='foreign' if mode=='plan-v4-foreign-composition-resume' else sid
            out({'method':'v4/conversation/contextCompositionChanged','params':{'sessionId':context_sid,'revision':1}})
    elif method=='session/setMode':
        proof(set_mode=p['mode'])
        if plan_case:
            assert mode.endswith('-resume') and p['mode']=='plan' and p['expectedRevision']==revision
            plan_enabled=True; revision+=1
            if mode!='plan-v4-cold-noop-resume': seq+=1
        else:
            native_mode=p['mode']
    elif method=='v4/conversation/subscribe':
        assert plan_case and p['topic']=='conversation/'+sid and p['clientMode']=='desktop-continuous'
        plan_connection=p['connectionId']
        if mode=='plan-v4-replaced-bundle': wait('plan-proof')
        out({'id':r['id'],'result':{'ack':{'subscriptionId':'sub-1','mode':'snapshot','logEpoch':'epoch-1'}}})
        if mode=='plan-v4-missing': continue
        active_sid='foreign' if mode=='plan-v4-foreign-session' else sid
        topic='conversation/'+active_sid
        epoch='foreign-epoch' if mode=='plan-v4-foreign-epoch' else 'epoch-1'
        subscription='foreign-sub' if mode=='plan-v4-foreign-sub' else 'sub-1'
        plan_seq=12 if mode=='plan-v4-cold-noop-resume' else seq
        plan_revision=7 if mode=='plan-v4-cold-noop-resume' else (1 if mode=='plan-v4-stale-frame' else 0)
        snapshot={'protocolVersion':1,'sessionId':active_sid,'logEpoch':epoch,'seq':plan_seq,'revision':plan_revision,
                  'config':{'mode':native_mode,'planEnabled':plan_enabled and mode!='plan-v4-disabled'}}
        frame={'topic':topic,'subscriptionId':subscription,'sentAt':1,'fromSeq':plan_seq,'toSeq':plan_seq,
               'payload':{'kind':'snapshot','snapshot':snapshot}}
        out({'method':'v4/conversation/frame','params':{'wireVersion':3,'kind':'complete','deliveryKind':'initial',
             'logicalFrameId':subscription+'-lf-1','logicalFrameOrdinal':1,'topic':topic,'subscriptionId':subscription,'frame':frame}})
        continue
    elif method=='v4/conversation/unsubscribe':
        assert p=={'topic':'conversation/'+sid,'subscriptionId':'sub-1','connectionId':plan_connection}
        out({'id':r['id'],'result':{}})
        continue
    elif method=='session/read':
        assert plan_case and p=={'sessionId':sid}
        if mode=='plan-v4-changed-revision': revision+=1

    elif method=='session/subscribe':
        if mode=='plan-v4-new-legacy-event': seq+=1
        events=[]
        if r['id']=='plan-proof-replay':
            assert plan_case and mode.endswith('-resume') and p['afterSeq']==3 and seq==4
            transition={'eventId':'session-change','sessionId':'foreign' if mode=='plan-v4-foreign-replay-resume' else sid,
                        'deliveryKind':'desktop-continuous','seq':3 if mode=='plan-v4-stale-replay-resume' else seq,
                        'timestamp':1,'type':'session.updated','payload':{'mode':native_mode,
                        'previousMode':native_mode,'planEnabled':mode!='plan-v4-disabled-replay-resume',
                        'previousPlanEnabled':False,'source':'command'}}
            if mode!='plan-v4-missing-replay-resume': events.append(transition)
        out({'id':r['id'],'result':{'sessionId':sid,'eventSeq':seq,'events':events}})

        if mode=='blocked-input':wait('write')
        continue
    elif method=='session/send':
        if plan_case:
            assert plan_enabled and p['expectedRevision']==revision
            proof(send_revision=p['expectedRevision'])
        record=json.loads((home/'sessions.json').read_text())['sessions'][0]
        proof(send_marker_present='zcodePendingInput' in record,sid_durable=record.get('providerSessionId')==sid,content_ok=p['content'].startswith('literal user input'),native_mode=native_mode)
        started={'turnNumber':1,'input':p['content'],'inputId':p['inputId'],'queryId':p['queryId']}
        ack={'id':r['id'],'result':{'sessionId':sid,'accepted':True,'stateRevision':9}}
        if mode=='wrong-ack':ack['id']='wrong-id'
        if mode=='missing-start-id':started.pop('inputId')
        if mode=='event-first' or mode=='event-first-hold':
            event('turn.started',started)
            if mode.endswith('hold'):wait('ack')
            out(ack)
        else:
            out(ack)
            if mode=='ack-first-hold':wait('start')
            if mode!='ack-only':event('turn.started',started)
        if mode in ('ack-only','missing-start-id','wrong-ack'):wait('never')
        if mode=='duplicate-during-accept':wait('duplicate')
        if mode in ('duplicate-wire','duplicate-during-accept'):
            sys.stdout.write('{"method":"session/event","method":"session/event","params":{}}\n');sys.stdout.flush();wait('never')
        if mode=='blocked-running':wait('running')
        if mode=='event-flood':
            wait('flood')
            for i in range(500):event('model.streaming',{'kind':'text_delta','delta':'bounded-event'})
            wait('never')
        if mode=='reverse-running':
            wait('reverse-running')
            out({'id':'running-prefs','method':'session/requestRuntimePreferences','params':{'sessionId':sid,'scope':'runtime-materialization'}})
            wait('never')
        event('model.streaming',{'kind':'text_delta','delta':private_key if mode=='reflect-key' else 'hello from native'})
        if mode=='finish-only':event('model.streaming',{'kind':'finish','done':True});sys.exit(0)
        terminal={'response':private_key if mode=='reflect-key' else 'hello from native','tokenCount':1,'toolCallCount':0,'duration':1,'inputId':p['inputId'],'resultType':'success'}
        if mode=='malformed-terminal':terminal.pop('resultType')
        if mode=='failed-terminal':event('turn.failed',{'error':{'type':'fixture','message':'failure'},'turnPhase':'execute','inputId':p['inputId']})
        else:event('turn.completed',terminal)
        continue
    elif method=='session/close':(home/'closed.entered').touch();out({'id':r['id'],'result':{'closed':True}});sys.exit(0)
    else:raise AssertionError('unexpected host method')
    projection={'sessionId':sid}
    if (mode.startswith('native-018-') and (method=='session/create' or mode=='native-018-stale-projection')) or (plan_case and not mode.endswith('-resume')):
        projection={'sessionId':'unknown','status':'idle','turnCount':0,'pendingPermissions':[],'activeToolCalls':[],'backgroundJobs':[]}
    out({'id':r['id'],'result':{'protocol':{'name':'ZCode Protocol','version':1},'session':{'sessionId':sid,'workspace':workspace,'sessionKind':'interactive','title':'','mode':native_mode,'status':'idle','createdAt':1,'updatedAt':2},'settings':{},'projection':projection,'runtime':{'eventSeq':seq,'stateRevision':revision,'pendingRequestIds':['background-request'] if mode=='plan-v4-pending-read' and method=='session/read' else []},'messages':([{'opaqueHistory':'h'*(3*1024*1024)}] if mode=='large-snapshot' else [])}})
