import test from 'node:test'
import assert from 'node:assert/strict'
import {build,label} from '../lib/graph.mjs'

const sid=n=>[8,4,4,4,12].map(len=>String(n).padStart(len,'0')).join('-')
const handle=n=>'orca_session_id:'+sid(n)
const workspace=(key,n,extra={})=>({
  hostId:'local',worktreeId:'worktree:'+key,displayName:'Nimbus',path:'/fiction/shared-checkout',
  agents:[{orcaSessionId:sid(n),agentType:'codex'}],...extra
})
const task=(number,extra={})=>({
  uid:'fixture-item-'+number,number,assignee:{botId:'fixture-ink',name:'Quill'},chat:{id:sid(5)},
  title:'Wind map',status:'in_progress',createdAt:9000+number,...extra
})
const message=(id,from,to,at,extra={})=>({
  id:'msg_'+id,from_handle:handle(from),to_handle:typeof to==='number'?handle(to):to,
  type:'handoff',created_at:new Date(at).toISOString(),...extra,
  get body(){throw Error('A message body is private')},
  get subject(){throw Error('A message subject is private')}
})
function sample(){
  return {
    workspaces:[
      workspace('dawn',1,{isActive:true,bot:'Cedar'}),workspace('dusk',2),
      workspace('grove',3,{displayName:'Grove'}),
      workspace('nest',4,{botHome:true,bot:'Cedar',status:'working'}),
      workspace('away',6,{hostId:'remote'}),workspace('past',7,{isArchived:true})
    ],
    bots:[{id:'fixture-tree',name:'Cedar',agent:'claude-code'},{id:'fixture-ink',name:'Quill',agent:'dsh'}],
    chats:[{id:sid(4),bot:'fixture-tree',home:true},{id:sid(5),bot:'fixture-ink',home:true}],
    messages:[],items:[],workers:[]
  }
}
const person=(result,name)=>result.view.people.find(p=>p.name===name)
const work=(result,key)=>result.workspaces.get(key)
const item=(result,n)=>result.view.tasks.find(t=>t.num===n)

test('Local identity survives shared names and paths. Remote, archived and bot homes stay out of the project list',()=>{
  const raw=sample()
  raw.workspaces.push(workspace('ambiguous',8),workspace('ambiguous',9))
  const result=build(raw),a=work(result,'dawn'),b=work(result,'dusk'),owner=person(result,'Cedar')
  assert.deepEqual([...result.workspaces.keys()],['dawn','dusk','grove'])
  assert.equal(result.view.active,a.id)
  assert.notEqual(a.id,b.id)
  assert.notEqual(a.name,b.name)
  assert.equal(a.owner,owner.id)
  assert.deepEqual(a.members,[a.agent,owner.id])
  assert.deepEqual(b.members,[b.agent])
  assert.equal(owner.state,'working')
  assert.equal(owner.ai,'claude')
  assert.equal(person(result,'Quill').ai,'deepseek')
  assert.deepEqual(result.meter.sessions.map(s=>s.session),[1,2,3].map(sid))
  assert.equal(result.routes.get(a.ref).workspace,'dawn')
  assert.equal(result.routes.get(b.ref).workspace,'dusk')
  raw.workspaces.reverse()
  assert.equal(work(build(raw),'dawn').id,a.id)
})

test('Ambiguous bot names, shared chat ownership and subagents cannot establish a project link',()=>{
  const raw=sample()
  raw.bots.push({id:'fixture-pine',name:'Cedar'})
  raw.chats.push({id:sid(5),bot:'fixture-pine'})
  raw.workspaces[0].agents.push({orcaSessionId:sid(8),parentPaneKey:'nested'},{orcaSessionId:sid(9),subagentObservation:true})
  raw.workspaces[1].agents.push({orcaSessionId:sid(3)})
  raw.messages=[1,3,6,7,8,9].map(n=>message('mixed'+n,n,n===1?5:4,1200+n))
  const result=build(raw)
  assert.equal(work(result,'dawn').owner,null)
  assert.deepEqual(result.view.events,[])
  assert.deepEqual(result.meter.marks,[])
  assert.deepEqual(result.meter.sessions.map(s=>s.session),[sid(1),sid(2)])
})

test('A shared bot home can answer two projects without charging either one for unrelated work',()=>{
  const raw=sample()
  raw.messages=[message('blue',1,5,1010),message('plum',2,5,1020),
    message('blue_ack',5,1,1030,{type:'status',thread_id:'msg_blue'}),
    message('plum_ack',5,2,1040,{type:'status',thread_id:'msg_plum'}),
    message('aside',5,4,1050)]
  raw.items=[task(601,{description:'msg_blue'}),task(602,{doneMeans:'msg_plum'}),
    task(603,{description:'msg_aside'}),task(604,{description:'msg_blue msg_plum'})]
  const result=build(raw),a=work(result,'dawn'),b=work(result,'dusk'),bot=person(result,'Quill')
  assert.equal(item(result,601).project,a.id)
  assert.equal(item(result,602).project,b.id)
  assert.equal(item(result,603).source,'unknown')
  assert.equal(item(result,604).source,'conflict')
  assert.equal(item(result,604).project,null)
  assert.deepEqual(result.view.events.map(e=>e.project),[a.id,b.id,a.id,b.id])
  assert.deepEqual(result.meter.marks.filter(m=>m.actor===bot.id).map(m=>[m.project,m.session]),[[a.id,sid(5)],[b.id,sid(5)]])
  for(const project of [a,b]){
    assert.ok(project.members.includes(bot.id))
    assert.equal(result.routes.get(project.links[bot.id]).session,sid(5))
  }
})

function delegation(sameRun=false){
  const raw=sample(),replyRun=sameRun?'run-ink':'run-tree'
  raw.messages=[
    message('origin',1,4,2010),
    message('pass',4,'run:run-ink',2020,{run_id:'run-ink'}),
    message('confirm',4,1,2030,{thread_id:'msg_origin',type:'status'}),
    message('accept',5,'run:'+replyRun,2040,{run_id:replyRun,thread_id:'msg_pass',type:'status'}),
    message('report',5,'dispatch:draw',2050,{run_id:'run-ink',type:'status'})
  ]
  raw.workers=[{dispatchId:'draw',runId:'run-ink',resource:{worktreeId:'grove'}}]
  raw.items=[task(731,{links:[{kind:'dispatch',ref:'draw'}]})]
  return {raw,groups:[['msg_pass','msg_confirm'],['msg_accept','msg_report']]}
}

for(const sameRun of [false,true])test('A '+(sameRun?'same-run':'cross-run')+' handoff preserves both the originating project and the separate execution location',()=>{
  const {raw,groups}=delegation(sameRun)
  for(const input of [raw,{...raw,messages:[...raw.messages].reverse()}]){
    const result=build(input,{groups}),origin=work(result,'dawn'),site=work(result,'grove')
    const job=item(result,731),coordinator=person(result,'Cedar'),artist=person(result,'Quill')
    assert.equal(job.project,origin.id)
    assert.equal(job.source,'evidence')
    assert.deepEqual(job.locations,[site.id])
    assert.equal(result.routes.get(job.ref).session,sid(5))
    assert.deepEqual(result.view.events.map(e=>[e.project,e.from,e.to]),[
      [origin.id,origin.agent,coordinator.id],[origin.id,coordinator.id,artist.id],
      [origin.id,coordinator.id,origin.agent],[origin.id,artist.id,coordinator.id]
    ])
    assert.deepEqual(result.meter.marks.filter(m=>m.actor===artist.id).map(m=>m.project),[origin.id,origin.id])
    assert.deepEqual(site.members,[site.agent])
  }
})

test('A worker location, a shared run or a nearby timestamp alone cannot establish origin',()=>{
  for(const omission of ['no-turns','no-dispatch','no-thread','wrong-chat','duplicate','wrong-sender','out-of-order','wrong-receipt','unbound']){
    const {raw,groups}=delegation()
    if(omission==='no-turns')groups.length=0
    if(omission==='no-dispatch')raw.messages.pop()
    if(omission==='no-thread')delete raw.messages[3].thread_id
    if(omission==='wrong-chat')raw.items[0].chat.id=sid(8)
    if(omission==='duplicate')raw.messages.push(message('pass',2,5,2015))
    if(omission==='wrong-sender')raw.messages[4].from_handle=handle(4)
    if(omission==='out-of-order')raw.messages[3].created_at=new Date(1900).toISOString()
    if(omission==='wrong-receipt')raw.messages[4].run_id='run-other'
    if(omission==='unbound')Object.assign(raw.messages[3],{run_id:'run_unbound',to_handle:'run:run_unbound'})
    const result=build(raw,{groups}),job=item(result,731)
    assert.equal(job.project,null,omission)
    assert.equal(job.source,'unknown',omission)
    assert.deepEqual(job.locations,[work(result,'grove').id])
  }
})

test('Conflicting handoffs do not get resolved by the ordering of messages or group discovery',()=>{
  const {raw,groups}=delegation()
  raw.messages.push(message('rival',4,2,2035,{type:'status'}))
  groups[0].push('msg_rival')
  for(const order of [groups,[...groups].reverse()]){
    const result=build(raw,{groups:order}),job=item(result,731)
    assert.equal(job.source,'conflict')
    assert.equal(job.project,null)
    assert.deepEqual(result.view.events,[])
    const veto=result.meter.marks.filter(m=>m.session===sid(5)&&m.at===2040)
    assert.deepEqual(new Set(veto.map(m=>m.project)),new Set([work(result,'dawn').id,work(result,'dusk').id]))
  }
})

test('Manual classification moves only the task, preserving automatic evidence, events and billing',()=>{
  const {raw,groups}=delegation()
  raw.items.push(task(732),task(733,{workspaceId:'worktree:dusk'}),task(734,{worktreeId:'dawn'}))
  raw.workspaces[1].linkedItems=[{uid:'fixture-item-734'}]
  const original=build(raw,{groups}),a=work(original,'dawn'),b=work(original,'dusk')
  const pins={[item(original,731).id]:b.id,[item(original,732).id]:a.id,[item(original,733).id]:'untrusted'}
  const next=build(raw,{groups,pins})
  assert.equal(item(next,731).project,b.id)
  assert.equal(item(next,731).auto,a.id)
  assert.equal(item(next,731).source,'manual')
  assert.equal(item(next,732).project,a.id)
  assert.equal(item(next,732).auto,null)
  assert.equal(item(next,733).project,b.id)
  assert.equal(item(next,733).source,'evidence')
  assert.equal(item(next,734).source,'conflict')
  assert.deepEqual(next.meter,original.meter)
  assert.deepEqual(next.view.events,original.view.events)
})

test('Public projection excludes raw handles, file paths, identifiers, credentials and private annotations',()=>{
  const {raw,groups}=delegation()
  raw.items[0].description='private-annotation'
  raw.items[0].title='file:///fiction/only-here'
  raw.workspaces[0].displayName='token=masked-example'
  raw.bots[1].name='nobody@example.invalid'
  const result=build(raw,{groups}),projection=JSON.stringify(result.view)
  for(const fragment of ['fixture-',sid(1),sid(4),sid(5),'orca_session_id:','run-ink','msg_pass','worktree:',
    'dispatch:draw','/fiction/','private-annotation','masked-example','example.invalid'])assert.ok(!projection.includes(fragment),fragment)
  assert.equal(item(result,731).project,work(result,'dawn').id)
  for(const value of [null,{},'https://example.invalid','~/fiction','API_KEY = fixture','0'.repeat(50)])
    assert.equal(label(value,'hidden'),'hidden')
  assert.equal(label('Quill\u202eTest'),'Quill Test')
  assert.equal(label('🌠🌠🌠','',2),'🌠🌠')
})

test('Untrusted statuses and invalid senders cannot become active records or set prototype properties',()=>{
  const raw=sample()
  raw.items=[task(821,{status:'__proto__'}),task(822,{status:'constructor'}),task(823,{status:'toString'})]
  raw.messages=[message('ghost',1,5,4100,{from_handle:'orca_session_id:../invalid'}),
    message('wrong',1,5,4101,{type:'constructor'}),message('broken',1,5,4102,{created_at:'invalid'})]
  const result=build(raw)
  assert.deepEqual(result.view.events,[])
  assert.deepEqual(result.view.tasks.map(t=>t.status),['planned','planned','planned'])
})

for(const mixed of [false,true])test('Two recipients cannot win by responding first ('+(mixed?'mixed':'cross-run')+' replies)',()=>{
  const {raw,groups}=delegation(mixed)
  raw.bots.push({id:'fixture-sky',name:'Cirrus'})
  raw.chats.push({id:sid(8),bot:'fixture-sky',home:true})
  raw.items.push(task(881,{assignee:{botId:'fixture-sky',name:'Cirrus'},chat:{id:sid(8)},links:[{kind:'dispatch',ref:'shade'}]}))
  raw.messages.push(message('echo',8,'run:run-sky',2060,{run_id:'run-sky',thread_id:'msg_pass',type:'status'}),
    message('finish',8,'dispatch:shade',2070,{run_id:'run-ink',type:'status'}))
  groups.push(['msg_echo','msg_finish'])
  for(const order of [groups,[...groups].reverse()])for(const messages of [raw.messages,[...raw.messages].reverse()]){
    const result=build({...raw,messages},{groups:order})
    assert.deepEqual(result.view.tasks.map(t=>t.project),[null,null])
    assert.ok(!result.meter.marks.some(m=>m.session===sid(5)||m.session===sid(8)))
  }
})

test('Multiple acknowledgements from the same recipient do not imply multiple recipients',()=>{
  const {raw,groups}=delegation()
  raw.messages.push(message('again',5,'run:run-tree',2041,{run_id:'run-tree',thread_id:'msg_pass',type:'status'}))
  groups[1].push('msg_again')
  const result=build(raw,{groups})
  assert.equal(item(result,731).project,work(result,'dawn').id)
  assert.deepEqual(result.view.events.filter(e=>e.from===person(result,'Quill').id).map(e=>e.at),[2040,2041])
})

test('Even a dispatch attributed solely by explicit task metadata keeps its billing after a manual move',()=>{
  const {raw}=delegation()
  raw.messages=raw.messages.slice(-1)
  raw.items[0].workspaceId='dawn'
  const original=build(raw),a=work(original,'dawn'),b=work(original,'dusk')
  const moved=build(raw,{pins:{[item(original,731).id]:b.id}})
  assert.equal(item(moved,731).project,b.id)
  assert.deepEqual(original.meter.marks.map(m=>m.project),[a.id])
  assert.deepEqual(moved.meter,original.meter)
})
