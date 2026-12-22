import {test} from 'node:test'
import assert from 'node:assert/strict'
import {measure} from '../meters/index.mjs'
import {priceTurn,publicModel} from '../meters/token-price.mjs'

const sid = i => [8,4,4,4,12].map((len,k) => String(k===4?i:0).padStart(len,'0')).join('-')
const owner = (project='p1',actor='a1',session=sid(1)) => ({session,project,actor})
const mark = (id,at,project='p1',actor='a1',session=sid(1)) => ({...owner(project,actor,session),id,at})
const req = (model='gpt-5.4',input=2,cached=1,output=1) => ({model,input,cached,output,maxInput:input})
const turn = (n=1,extra={}) => ({session:sid(1),turn:'internal_turn_'+n,
  start:n*100,end:n*100+90,provider:'codex',tokens:3,breakdown:[req()],...extra})

test('A shared chat keeps projects separate, including multiple handoffs in a single turn',async()=>{
  const marks=[mark('e1',100),mark('e2',190),mark('e3',200,'p2'),mark('e3',200,'p2')]
  const r=await measure({marks},async input=>{
    assert.deepEqual(input.sessions,[sid(1)])
    assert.equal(input.since,0)
    assert.deepEqual(Object.keys(input).sort(),['sessions','since','until'])
    return [turn(),turn(2,{provider:'kimi',tokens:14,breakdown:[req('kimi-code/k3.1-pro',10,5,4)]}),
      turn(3),turn(4,{session:sid(2)})]
  })
  assert.deepEqual(r.totals,[
    {project:'p1',actor:'a1',tokens:3,nanoUsd:17750,pricedTokens:3,turns:1,providers:['codex'],models:['gpt-5.4']},
    {project:'p2',actor:'a1',tokens:14,nanoUsd:51000,pricedTokens:14,turns:1,providers:['kimi'],models:['kimi-k3.1-pro']}
  ])
  assert.deepEqual(r.events.map(e=>[e.id,e.group]),[['e1',1],['e2',1],['e3',2]])
  assert.equal(r.mixed,0)
  assert.equal(r.missing,0)
  assert.ok(r.available)
})

test('An exclusive project chat is counted once and never reused as a Bot claim',async()=>{
  const sessions=[owner(),owner()]
  const r=await measure({sessions,marks:[mark('e1',150),mark('e2',250,'p1','a2'),mark('e3',320,'p2')]},
    async()=>[turn(),turn(2),turn(3),turn(4,{tokens:5,breakdown:null}),turn(5,{end:null})])
  assert.equal(r.totals[0].tokens,8)
  assert.equal(r.totals[0].turns,2)
  assert.equal(r.totals[0].pricedTokens,3)
  assert.equal(r.totals[0].nanoUsd,17750)
  assert.equal(r.events.length,1)
  assert.equal(r.mixed,2)
  assert.equal(r.missing,1)
  const clash=await measure({sessions:[owner(),owner('p2')]},async()=>[turn()])
  assert.equal(clash.mixed,1)
  assert.deepEqual(clash.totals,[])
})

test('Time alone, unsettled or malformed usage and an event shared by two turns are insufficient',async()=>{
  for (const turns of [
    [turn(1,{session:sid(2)})], [turn(),turn(2,{start:135})], [turn(1,{tokens:null})],
    [turn(1,{end:null})], [turn(1,{completed:false})], [turn(1,{end:Date.now()+900000})],
    [turn(1,{tokens:-1})], [turn(1,{tokens:4.5})], [turn(1,{tokens:'11'})], [turn(1,{provider:'untrusted'})]
  ]) {
    const r=await measure({marks:[mark('e1',150)]},async()=>turns)
    assert.deepEqual(r.totals,[])
    assert.deepEqual(r.events,[])
    assert.equal(r.missing,1)
  }
  const r=await measure({marks:[mark('e1',150),mark('e1',250)]},async()=>[turn(),turn(2)])
  assert.deepEqual(r.events,[])
  assert.deepEqual(r.totals,[])
})

test('Unknown names, extra properties and native references cannot enter the frame',async()=>{
  const raw={prompt:'REDACT_ME',path:'HIDDEN_PATH',provider:'kimi',breakdown:[req('kimi-code/k9-custom')] }
  const r=await measure({sessions:[owner()],marks:[mark('e1',150)]},async()=>[turn(1,raw)])
  assert.doesNotMatch(JSON.stringify(r),/REDACT_ME|HIDDEN_PATH|internal_turn|custom|session|breakdown|0000/)
  assert.equal(r.totals[0].tokens,3)
  assert.equal(r.totals[0].nanoUsd,null)
  assert.deepEqual(r.totals[0].models,[])
  assert.equal(publicModel('codex','gemini-4-neon'),null)
  assert.equal(publicModel('kimi','kimi-code/kimi-for-coding'),'kimi-for-coding')
})

test('Reader failure, oversized scope and untrusted selectors degrade without exposing errors',async()=>{
  let calls=0
  const fail=async()=>{calls++;throw new Error('fixture-error')}
  for (const input of [{},{marks:[mark('not a key',188)]},{sessions:[owner('p','a','not-a-session')]},
    {sessions:Array.from({length:501},(_,i)=>owner('p','a',sid(i)))}]){
    assert.equal((await measure(input,fail)).available,false)
  }
  assert.equal(calls,0)
  const r=await measure({sessions:[owner()]},fail)
  assert.equal(calls,1)
  assert.deepEqual(r,{totals:[],events:[],missing:0,mixed:0,available:false})
})

test('Only published model identifiers can be priced. Cache and long-context rules differ by provider',()=>{
  for (const [provider,model,nano] of [
    ['codex','gpt-5.4',17750],['kimi','kimi-code/k3.1-pro',12200],
    ['antigravity','gemini-4-hydrogen',9075],['antigravity','gemini-4-neon-h',18150],
    ['antigravity','claude-opus-5-5-high',24200]
  ]){
    const t=turn(1,{provider,breakdown:[req(model)]})
    assert.equal(priceTurn(t),nano)
    assert.equal(priceTurn({...t,breakdown:[{...req(model),write:1}]}),null)
    assert.equal(priceTurn({...t,breakdown:[req(model,2,3)]}),null)
    assert.equal(priceTurn({...t,tokens:4}),null)
    assert.equal(priceTurn({...t,provider:'other'}),null)
  }
  assert.equal(priceTurn(turn(1,{provider:'kimi',breakdown:[req('kimi-code/kimi-for-coding')]})),null)
  const large=(provider,model)=>priceTurn(turn(1,{provider,tokens:272002,breakdown:[req(model,272001,272000)]}))
  assert.equal(large('codex','gpt-5.4'),2*(2500+250*272000)+22500)
  assert.equal(large('kimi','kimi-code/k3.1-pro'),2000+200*272000+10000)
  assert.equal(large('antigravity','gemini-4-neon'),3000+150*272000+15000)
})

test('DeepSeek pricing uses each request in UTC, including off-peak and public holidays',async()=>{
  for(const [ymd,h,nano] of [
    ['2026-11-02',0,753],['2026-11-02',1,1506],['2026-11-02',4,753],
    ['2026-11-02',6,1506],['2026-11-02',10,753],['2026-11-01',1,753],
    ['2026-10-01',1,753],['2027-06-09',1,753],['2030-11-04',1,null]
  ]){
    const at=Date.parse(ymd+'T00:00:00Z')+h*3600000
    const t=turn(1,{provider:'dsh',start:at-1,end:at+4,
      breakdown:[{...req('deepseek-v4-flash'),at,endAt:at+1}]})
    assert.equal(priceTurn(t),nano)
    assert.equal(priceTurn({...t,end:at}),null)
    assert.equal(priceTurn({...t,breakdown:[req('deepseek-v4-flash')]}),null)
  }
  const at=Date.UTC(2026,9,1,1)
  const r=await measure({sessions:[owner()]},async()=>[turn(1,{provider:'dsh',start:at-1,end:at+4,
    breakdown:[{...req('deepseek-v4-flash'),at,endAt:at+1}]})])
  assert.deepEqual(r.totals[0]?.providers,['deepseek'])
})
