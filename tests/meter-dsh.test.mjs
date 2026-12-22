import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

const plugin=fileURLToPath(new URL('../meters', import.meta.url))
const setup=String.raw`
import json, os, sys, sqlite3, subprocess, tempfile, time
from pathlib import Path
sys.path.insert(0,sys.argv[1])
import dsh_meter as d
from uuid import UUID
native=str(UUID(int=1))
sid=str(UUID(int=2))
head=dict(type='session',id=native,version=4,isSeeded=False,delegationDepth=0)
events=[]
def emit(kind,at,**data):
    events.append(dict(type=kind,seq=len(events),time=at,data=data))
def turn(t,at):
    emit('turn/start',at,turn=t)
    for n in (1,2):
        emit('step/start',at+1,turn=t,step=n)
        emit('assistant/message',at+4,turn=t,step=n,
             message=dict(id=str((t,n)),role='assistant',content='private',
                          source=dict(provider='deepseek-official',model='deepseek-v4-flash',kind='model')),
             usage=dict(inputTokens=1,cacheReadTokens=10,cacheWriteTokens=0,
                        outputTokens=2,totalTokens=13))
        emit('step/end',at+6,turn=t,step=n)
        at+=7
    emit('turn/end',at+15,turn=t,reason=dict(kind='completed'))
turn(1,20)
turn(2,120)
def blob():
    return ('\n'.join(json.dumps(x,separators=(',',':')) for x in [head,*events])+'\n').encode()
def read():
    return d._turns(blob(),native)
def row(start,end):
    return dict(provider='dsh',session=sid,start=start,end=end,completed=True,tokens=None)
def link(db,s):
    chain=[dict(handle=dict(agent='dsh',transport='acp',nativeId=native))]*2
    db.execute("INSERT INTO agent_session_records VALUES(?,?)",(s,json.dumps(dict(provider='dsh',providerHandleChain=chain))))
def fixture(home):
    db=sqlite3.connect(':memory:')
    db.execute('CREATE TABLE agent_session_records(session_id,record_json)')
    link(db,sid)
    file=home/'.dsh/sessions/key'/native/'session.v4.jsonl.zstd'
    file.parent.mkdir(parents=True)
    file.write_bytes(b'placeholder')
    return db,file
`
function run(t,body){
  const result=spawnSync('/usr/bin/python3',['-IB','-c',setup+body,plugin],{encoding:'utf8',timeout:5000})
  if(result.status===77)return t.skip('No local zstd executable')
  assert.equal(result.status,0,result.stderr)
  assert.equal(result.stdout,'')
}
test('DSH reads immutable native usage, normalizes cache and preserves per-step pricing times',t=>run(t,`
if not d._ZSTD: sys.exit(77)
with tempfile.TemporaryDirectory() as tmp:
    home=Path(tmp).resolve()
    db,file=fixture(home)
    file.write_bytes(subprocess.check_output([d._ZSTD,'-qc'],input=blob()))
    before=file.read_bytes()
    rows={1:row(10,90),2:row(100,180)}
    d.enrich(db,rows,home)
    assert file.read_bytes()==before
    assert [r['tokens']for r in rows.values()]==[26,26]
    assert rows[1]['breakdown']==[dict(model='deepseek-v4-flash',input=11,cached=10,output=2,
                                       maxInput=11,at=at,endAt=at+3)for at in (21,28)]
    assert rows[2]['breakdown'][0]['at']==121
    assert 'private' not in json.dumps(rows)
    for limit in ('_MAX_INPUT','_MAX_OUTPUT'):
        old=getattr(d,limit)
        setattr(d,limit,3)
        out=row(10,90)
        d.enrich(db,{1:out},home)
        assert out['tokens'] is None
        setattr(d,limit,old)
    file.write_bytes(before[:-4])
    out=row(10,90)
    d.enrich(db,{1:out},home)
    assert out['tokens'] is None
`))
test('DSH excludes unverified rollups, malformed counters and interrupted steps',t=>run(t,`
msg=events[2]['data']
for key,val in (('totalTokens',44),('cacheReadTokens',-1),('inputTokens',True),('cacheWriteTokens',1)):
    prior=msg['usage'][key]
    msg['usage'][key]=val
    assert len(read())==1 and read()[0][0]==120
    msg['usage'][key]=prior
usage=msg.pop('usage')
assert len(read())==1
msg['usage']=usage
msg['message']['source']['model']='sensitive-other-id'
assert read()[0][2][0]['model'] is None
msg['message']['source']['provider']='other'
assert len(read())==1
msg['message']['source']['provider']='deepseek-official'
events.pop()
assert len(read())==1
events[7]['data']['reason']['kind']='aborted'
assert not read()
`))
test('DSH rejects ambiguous scope, shared handles, duplicate folders and symlinks',t=>run(t,`
d._ZSTD='unused'
d._read=lambda path,deadline:blob()
with tempfile.TemporaryDirectory() as tmp:
    home=Path(tmp).resolve()
    db,file=fixture(home)
    def verify(*rows):
        d.enrich(db,dict(enumerate(rows)),home)
        assert all(r['tokens'] is None for r in rows)
    verify(row(10,90),row(15,80))
    verify(row(10,180))
    verify(row(21,90))
    verify(dict(row(10,90),completed=False))
    verify(dict(row(10,90),provider='codex'))
    verify(dict(row(10,90),session='another'))
    twin=home/'.dsh/sessions/key2'/native/file.name
    twin.parent.mkdir(parents=True)
    twin.write_bytes(b'copy')
    verify(row(10,90))
    twin.unlink()
    link(db,'shared')
    verify(row(10,90))
    db.execute("DELETE FROM agent_session_records WHERE session_id='shared'")
    external=home/'outside'
    file.rename(external)
    file.symlink_to(external)
    verify(row(10,90))
    head['isSeeded']=True
    assert not read()
    head.update(isSeeded=False,delegationDepth=1)
    assert not read()
    head.update(delegationDepth=0,id='different')
    assert not read()
`))
test('DSH rejects duplicate messages and sequence gaps without using estimated context',t=>run(t,`
events[2]['data']['message']['id']=events[5]['data']['message']['id']
try: read()
except ValueError: pass
else: raise AssertionError()
events[2]['data']['message']['id']='restored'
events[4]['seq']+=1
try: read()
except ValueError: pass
else: raise AssertionError()
`))
