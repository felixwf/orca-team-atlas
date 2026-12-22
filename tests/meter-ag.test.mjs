import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

const plugin=fileURLToPath(new URL('../meters/',import.meta.url))
const fixture=String.raw`
import sys, sqlite3, tempfile, shutil
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from ag_meter import enrich
tmp = tempfile.TemporaryDirectory()
home = Path(tmp.name).resolve()
base = home/'Library/Application Support/orca/agy-sessions'
from uuid import UUID
cascade = str(UUID(int=123))
action = cascade.encode()
source = base/('a'*32)/'conversations'/(cascade+'.db')
source.parent.mkdir(parents=True)
db = sqlite3.connect(source)
db.executescript("""
CREATE TABLE trajectory_meta(cascade_id);
CREATE TABLE steps(idx,step_type,status,metadata,step_payload);
CREATE TABLE gen_metadata(data);
""")
db.execute('INSERT INTO trajectory_meta VALUES (?)',(cascade,))

def vi(n):
    return bytes([n]) if n<128 else bytes([128+(n&127)])+vi(n>>7)
def pack(*args):
    return b''.join(vi(k*8)+vi(v) if type(v)==int else vi(k*8+2)+vi(len(v))+v for k,v in args)
def stamp(ms):
    return pack((1,ms//1000),(2,(ms%1000)*1000000))
def start(i,ms):
    record = pack((1,stamp(ms)),(12,action))
    db.execute("INSERT INTO steps VALUES (?,14,3,?,'ignored')",(i,record))
def generation(i,ms,request,fresh,cached,out,model=1532,alias=b'gemini-4-neon',backend=24,reason=2,delta=0):
    def counts(d):
        return pack((1,model),(2,fresh+d),(3,out),(5,cached),(6,backend),(7,request),
                    (9,reason),(10,out-2))
    step = pack((1,stamp(ms)),(8,stamp(ms+20)),(9,counts(0)),(12,action))
    db.execute("INSERT INTO steps VALUES (?,15,3,?,'ignored')",(i,step))
    usage = pack((3,model),(4,counts(delta)),(19,alias))
    db.execute('INSERT INTO gen_metadata VALUES (?)',(pack((1,usage),(2,vi(i)),(4,action)),))
def turn(id='first',ts=1,end=3000,provider='antigravity',completed=True):
    return dict(turn='p:'+cascade+':'+id,session='session',provider=provider,
                tokens=None,completed=completed,start=ts,end=end)
def finish():
    db.commit()
    db.close()
def measured(*turns):
    enrich(None,dict(enumerate(turns)),home)
    return [t.get('tokens') for t in turns]
`

function check(body){
 const result=spawnSync('python3',['-IB','-c',fixture+body,plugin],{encoding:'utf8'})
 assert.equal(result.status,0,result.stderr)
 assert.equal(result.stdout,'')
}
test('Antigravity uses all requests once, including cache hits, with no repeated output tokens',()=>{
 check(`
start(0,10)
generation(1,20,b'1',15000,0,55)
generation(3,500,b'2',2000,15500,120,1533,b'gemini-4-neon-h')
start(150,2000)
generation(151,4000,b'3',10,50,60,1525,b'gemini-4-hydrogen')
finish()
first,second=turn(),turn('second',1900,4500)
assert measured(first,second)==[32675,120]
assert first['breakdown'][1]==dict(input=17500,cached=15500,output=120,model='gemini-4-neon-h',maxInput=17500)
assert list(second['breakdown'][0])==['model','input','cached','output','maxInput']
`)
})
test('Antigravity can recover switched provider history by native UUID only with a proven request',()=>{
 check(`
start(0,10)
generation(1,20,b'1',180,70,30,1402,b'claude-opus-5-5-high',26)
marker = pack((1,pack((3,1402),(4,pack((1,1402))))),(10,1))
db.execute('INSERT INTO gen_metadata VALUES (?)',(marker,))
finish()
a=turn(provider=None)
b=turn(provider=None);b['turn']='p:'+str(UUID(int=124))+':x'
assert measured(a,b,turn(provider='kimi'),turn(completed=False))==[280,None,None,None]
assert a['provider']=='antigravity' and b['provider'] is None
assert a['breakdown'][0]['model']=='claude-opus-5-5-high'
`)
})
test('Antigravity rejects overlapping owners, ambiguous input groups, incomplete and duplicate files',()=>{
 check(`
start(0,10)
generation(1,20,b'1',110,99,30)
start(2,500)
generation(3,750,b'2',130,99,30)
finish()
assert measured(turn(),turn('2'))==[None,None]
assert measured(turn())==[None]
assert measured(turn(end=35))==[None]
assert measured(turn(end=400))==[239]
side=source.with_name(source.name+'-wal')
side.write_bytes(b'x')
assert measured(turn(end=400))==[None]
side.unlink()
copy=base/('b'*32)/'conversations'/source.name
copy.parent.mkdir(parents=True)
shutil.copyfile(source,copy)
assert measured(turn(end=400))==[None]
`)
})
test('Antigravity skips duplicated or malformed generations, unknown models and disagreement between sources',()=>{
 for(const suffix of [',alias=b"gemini-other"',',reason=5',',delta=1',',backend=26','duplicate','truncated','trajectory']){
  const ext=suffix.startsWith(',')?suffix:''
  check(`
start(0,10)
generation(1,20,b'1',100,90,30${ext})
if "${ext?'invalid':suffix}"=='duplicate': generation(3,70,b'1',90,120,30)
if "${ext?'invalid':suffix}"=='truncated': db.execute("UPDATE gen_metadata SET data=x'FF'")
if "${ext?'invalid':suffix}"=='trajectory': db.execute("UPDATE trajectory_meta SET cascade_id='other'")
finish()
assert measured(turn())==[None]
`)
 }
})

test('A live WAL reads one committed snapshot and never counts in-flight writes',()=>{
 check(`
db.commit()
assert db.execute("PRAGMA journal_mode=WAL").fetchone()[0]=='wal'
start(0,10)
generation(1,20,b'1',110,99,30)
db.commit()
start(2,500)
generation(3,750,b'2',130,99,30)
assert measured(turn(end=400),turn('second',ts=450))==[239,None]
db.commit()
assert measured(turn(end=400),turn('second',ts=450))==[239,259]
finish()
`)
})
