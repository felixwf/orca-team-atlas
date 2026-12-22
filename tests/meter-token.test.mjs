import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const meter=fileURLToPath(new URL('../meters/token_meter.py',import.meta.url))
const id=n=>[8,4,4,4,12].map((len,i)=>String(i===4?n:0).padStart(len,'0')).join('-')
const session=id(1),thread=id(2)
const run=(home,args,request)=>{
  const x=spawnSync('/usr/bin/python3',['-ISB',...args],{env:{HOME:home,PATH:'/usr/bin:/bin'},input:JSON.stringify(request),encoding:'utf8'})
  assert.equal(x.status,0,x.stderr)
  assert.equal(x.stderr,'')
  return x.stdout
}
function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'orca-meter-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const app=join(home,'Library/Application Support/orca')
  const logs=join(home,'.codex/sessions/2026/01/02')
  mkdirSync(app,{recursive:true});mkdirSync(logs,{recursive:true})
  run(home,['-c',String.raw`
import sqlite3,json,sys
db=sqlite3.connect(sys.argv[1])
db.executescript("""
create table agent_session_records(session_id,record_json);
create table journal_items(session_id,epoch,item_id,kind,turn_item_id,turn_id,codex_thread_id,codex_turn_id,payload_json);
""")
for sid,provider in [(sys.argv[2],'codex'),(sys.argv[3],'kimi')]:
 db.execute("insert into agent_session_records values (?,?)",(sid,json.dumps(dict(provider=provider))))
 for i,turn in enumerate(sys.argv[5:]):
  start=i*100+1
  data=json.dumps(dict(body=dict(startedAt=start,completedAt=start+90,state="completed" if i!=2 else "running",contextUsage=dict(used=dict(usedTokens=12345)))))
  db.execute("insert into journal_items values (?,1,?,'turn',null,?,null,null,?)",(sid,i,turn,data))
  for j in range(2):
   db.execute("insert into journal_items values (?,1,?,'message',?,null,?,?,null)",(sid,10*i+j,i,sys.argv[4],turn))
db.commit()
`,join(app,'agent-session-domain.db'),session,id(9),thread,id(3),id(4),id(5)])
  return {
    home,
    log:lines=>writeFileSync(join(logs,'rollout-2026-01-02-'+thread+'.jsonl'),lines.join('\n')),
    read:opts=>JSON.parse(run(home,[meter],{sessions:[session],since:0,until:500,...opts}))
  }
}
const event=(type,other)=>JSON.stringify({timestamp:'2026-01-02',ordinal:1,type:'event_msg',payload:{type,...other}})
const start=n=>event('task_started',{turn_id:id(n)})
const done=n=>event('task_complete',{turn_id:id(n),last_agent_message:'ignored'})
const count=(total,last)=>event('token_count',{info:{total_token_usage:{total_tokens:total},last_token_usage:{total_tokens:last}}})

test('Only requested Orca turns, completed, deduplicated across counters and messages',t=>{
  const f=fixture(t)
  f.log([start(3),count(11,11),'{"type":"message","body":"not JSON',count(21,10),done(3),
    start(4),count(21,10),count(24,3),done(4),start(5),count(25,1),done(5)])
  const rows=f.read()
  assert.deepEqual(rows.map(r=>r.tokens),[21,3,null])
  assert.deepEqual(rows[0],{slot:0,turn:'0',start:1,end:91,tokens:21,provider:'codex'})
  for(const value of [session,thread,id(3),id(4),id(5)])assert(!JSON.stringify(rows).includes(value))
  assert.deepEqual(f.read({since:100,until:200}).map(r=>r.tokens),[3])
  assert.deepEqual(f.read({sessions:[id(9)]}).map(r=>r.tokens),[null,null,null])
  assert.deepEqual(f.read({sessions:['../bad']}),[])
})
test('No estimates on missing counts, mismatched turn or unconfirmed settlement',t=>{
  const f=fixture(t)
  f.log([start(3),count(50,10),done(3),start(4),count(60,10),done(3)])
  assert.deepEqual(f.read().map(r=>r.tokens),[null,null,null])
})
const model=(n,name='gpt-6.2-sol')=>JSON.stringify({
  timestamp:'2026-01-02',ordinal:1,type:'turn_context',
  payload:{turn_id:id(n),model:name,developer_instructions:'private details',cwd:'hidden-folder'}
})
const use=(input,cached,output,reasoning=0,write=0)=>({
  input_tokens:input,cached_input_tokens:cached,output_tokens:output,reasoning_output_tokens:reasoning,
  cache_write_input_tokens:write,total_tokens:input+output
})
const bill=(last,prior={},includes=true)=>event('token_count',{info:{
  last_token_usage:last,last_usage_includes_reasoning:includes,
  total_token_usage:Object.fromEntries(Object.entries(last).map(([k,v])=>[k,v+(prior[k]??0)]))
}})

test('Local adapter round trip keeps only public billing fields and maps session slots', {
  skip: process.platform!=='darwin'
},t=>{
  const f=fixture(t)
  f.log([start(3),model(3),bill(use(2,1,1)),done(3)])
  const worker=new URL('../meters/index.mjs',import.meta.url).href
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {homedir} from 'node:os'
    import {measure} from ${JSON.stringify(worker)}
    import assert from 'node:assert/strict'
    assert.equal(homedir(),process.env.HOME)
    const input=JSON.parse(process.argv[1])
    console.log(JSON.stringify(await measure(input)))
  `, JSON.stringify({marks:[
    {project:'p1',actor:'a1',session:id(9),id:'e2',at:3},
    {project:'p1',actor:'a2',session,id:'e1',at:7}
  ]})],{env:{HOME:f.home,PATH:'/usr/bin:/bin'},encoding:'utf8',timeout:12000})
  assert.equal(child.status,0,child.stderr)
  assert.equal(child.stderr,'')
  const output=JSON.parse(child.stdout)
  assert.deepEqual(output.totals,[{
    project:'p1',actor:'a2',tokens:3,nanoUsd:12100,pricedTokens:3,turns:1,
    providers:['codex'],models:['gpt-6.2-sol']
  }])
  assert.equal(output.missing,1)
  assert.deepEqual(output.events,[{id:'e1',tokens:3,nanoUsd:12100,group:1}])
  assert.ok(!child.stdout.includes(session)&&!child.stdout.includes(f.home))
})

test('Verified per-request model and billable counters preserve the long-input boundary and avoid double counting',t=>{
  const f=fixture(t)
  const short=use(272000,200000,10,6),long=use(272001,100001,11,7,42)
  f.log([start(3),model(3),bill(short),bill(short),model(3,'gpt-6.3-astra'),
    bill(long,short),done(3),start(4),bill(long,short),done(4)])
  const [row,other]=f.read()
  assert.deepEqual(row.breakdown,[
    {model:'gpt-6.2-sol',input:272000,cached:200000,output:10,maxInput:272000},
    {model:'gpt-6.3-astra',input:272001,cached:100001,output:11,maxInput:272001,write:42}
  ])
  assert.equal(row.tokens,544022)
  assert.equal(other.tokens,null)
  assert.ok(!other.breakdown)
  assert.doesNotMatch(JSON.stringify(row),/private|hidden|developer_instructions|cwd/)
})

test('Exact totals survive missing or unverified model identity, and the model never carries across turns',t=>{
  const f=fixture(t),first=use(12,4,5),second=use(27,22,10)
  for(const context of [model(3),model(4,'untrusted-model'),model(4,'gpt-custom'),'']){
    f.log([start(3),model(3),bill(first),done(3),start(4),context,bill(second,first),done(4)])
    const [one,two]=f.read()
    assert.equal(one.breakdown.length,1)
    assert.equal(two.tokens,37)
    assert.ok(!two.breakdown)
  }
})

test('One unverified delta suppresses the entire price breakdown without losing token totals',t=>{
  const f=fixture(t),first=use(8,4,3)
  for(const invalid of [
    bill(use(5,6,2),first),bill(use(5,3,2,0,3),first),bill(use(5,0,2,3),first),
    bill(use(5,0,2,1),first,false),bill(use(5,0,2),{...first,cached_input_tokens:3}),
    bill({...use(5,0,2),input_tokens:6},first),bill({...use(5,0,2),cached_input_tokens:undefined},first)
  ]){
    f.log([start(3),model(3),bill(first),invalid,done(3)])
    const [row]=f.read()
    assert.equal(row.tokens,18)
    assert.ok(!row.breakdown)
  }
})
