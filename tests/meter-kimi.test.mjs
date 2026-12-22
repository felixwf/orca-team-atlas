import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'

const source=fileURLToPath(new URL('../meters/kimi_meter.py',import.meta.url))
const native=n=>'session_'+[8,4,4,4,12].map((len,i)=>String(i===4?n:0).padStart(len,'0')).join('-')
const row=(n,start=1,end=100)=>({
  session:'orca-'+n,turn:'p:'+native(n)+':prompt%3A0123-'+start,start,end,provider:'kimi',tokens:null,completed:true
})
const wire=(n,t=10,model='k3.1-pro')=>{
  const promptId='msg_test'+n,turnId=n,agentId='main'
  const step=i=>({model,step:i,requestId:'req'+n+'-'+i})
  const usage=i=>({type:'usage.record',agentId,model:'kimi-code/'+model,
    usage:{inputOther:20+i,inputCacheRead:100,inputCacheCreation:i===2?10:0,output:3},
    usageScope:'turn',time:t+i})
  return [
    {type:'turn.prompt',agentId,input:[{text:'sensitive text'}],origin:{kind:'user'},promptId,turnId,trigger:'normal',time:t},
    {type:'context.append_message',agentId,privateText:'fixture note',time:t},
    usage(1),usage(2),
    {type:'turn.ended',agentId,turnId,reason:'completed',requestId:step(2).requestId,modelSteps:[step(1),step(2)],time:t+3},
    {type:'prompt.completed',agentId,promptId,reason:'completed',time:t+4}
  ]
}
function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'kimi-meter-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const file=(n,folder='wd_local')=>join(home,'.kimi-code/sessions',folder,native(n),'agents/main/wire.jsonl')
  const write=(n,events,folder)=>{
    const f=file(n,folder)
    mkdirSync(dirname(f),{recursive:true})
    writeFileSync(f,events.map(e=>JSON.stringify(e)).join('\n')+'\n')
    return f
  }
  const read=rows=>{
    const p=spawnSync('/usr/bin/python3',['-IB','-c',[
      'from pathlib import Path',
      'import json,runpy,sys',
      'rows=json.load(sys.stdin)',
      'runpy.run_path(sys.argv[1])["enrich"](None,dict(enumerate(rows)),Path(sys.argv[2]).resolve())',
      'print(json.dumps(rows))'
    ].join('\n'),source,home],{input:JSON.stringify(rows),encoding:'utf8'})
    assert.equal(p.status,0,p.stderr)
    assert.equal(p.stderr,'')
    assert.doesNotMatch(p.stdout,/sensitive|private|requestId|promptId|wire.jsonl/)
    return JSON.parse(p.stdout)
  }
  return {read,write,file}
}
test('Kimi main usage requires complete per-request counters and verifies modelSteps across turns',t=>{
  const {read,write}=fixture(t)
  write(1,[...wire(1),...wire(2,130,'kimi-for-coding')])
  const [a,b,c]=read([row(1),row(1,101,200),row(2)])
  assert.deepEqual(a.breakdown,[
    {model:'kimi-code/k3.1-pro',input:121,cached:100,maxInput:121,output:3},
    {model:'kimi-code/k3.1-pro',input:132,cached:100,maxInput:132,output:3,write:10}
  ])
  assert.equal(a.tokens,259)
  assert.equal(b.tokens,259)
  assert.equal(b.breakdown[0].model,'kimi-code/kimi-for-coding')
  assert.equal(c.tokens,null)
})
test('Task notices crossing a second Orca turn cannot leak into either project',t=>{
  const {read,write}=fixture(t)
  const notify=wire(10,99)
  Object.assign(notify[0],{trigger:'notify',origin:{kind:'task'}})
  const nested=wire(11,122)
  Object.assign(nested[0],{trigger:'notify',origin:{kind:'task'}})
  write(1,[...wire(1),...notify,...nested,...wire(2,150)])
  assert.deepEqual(read([row(1),row(1,101,200)]).map(r=>r.tokens),[259,259])
})
test('Missing, duplicated, malformed, ambiguous or out-of-window requests stay unknown',t=>{
  const {read,write}=fixture(t)
  const invalid=[
    r=>r.pop(), r=>r.splice(2,1), r=>r.splice(2,0,r[2]), r=>r[2].usage.output=-1,
    r=>r[3].usageScope='session', r=>r[2].usage.inputOther=false, r=>r[2].usage.inputOther=1.2,
    r=>delete r[3].usage.inputCacheRead, r=>r[2].usage.extra=15, r=>r[0].agentId='other',
    r=>r[2].model='user-provided-model', r=>r[2].model='kimi-code/k2.5',r=>r[4].reason='aborted',
    r=>r[4].modelSteps[0].requestId=r[4].modelSteps[1].requestId,r=>r[4].turnId=0,
    r=>r[5].promptId='unrelated', r=>r[2].time=2, r=>r[5].time=105, r=>r.push(...wire(55,60))
  ]
  const rows=invalid.map((damage,i)=>{
    const records=wire(i+1);damage(records);write(i+1,records);return row(i+1)
  })
  write(101,wire(101));write(102,wire(102));write(103,wire(103));write(104,wire(103))
  rows.push({...row(101),completed:false}, {...row(101),provider:'codex'}, row(102),row(102,5,200),row(103),row(104))
  for(const r of read(rows))assert.equal(r.tokens,null,r.session)
})
test('Kimi logs must be unique, local, non-symlinked and bound to the exact native session',t=>{
  const {read,write,file}=fixture(t)
  write(1,wire(1));write(1,wire(2),'wd_duplicate')
  const f=write(2,wire(3))
  mkdirSync(dirname(file(3)),{recursive:true})
  symlinkSync(f,file(3))
  const [a,b,c,d]=read([row(1),row(2),row(3),{...row(4),turn:'p:../bad:prompt%3A1'}])
  assert.deepEqual([a.tokens,b.tokens,c.tokens,d.tokens],[null,259,null,null])
})
