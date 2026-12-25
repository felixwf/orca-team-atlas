// Synthetic in-memory Orca, CLI, metadata and file adapters. No child processes,
// filesystem reads, live profile or application host are used by these tests.
import test from 'node:test'
import assert from 'node:assert/strict'
import activate,{service,defaults} from './worker.mjs'
import {collect,openTarget} from './lib/local.mjs'
import {updateArchive} from './lib/outputs.mjs'
import {opaque} from './lib/graph.mjs'

const sid=n=>[8,4,4,4,12].map(length=>String(n).padStart(length,'0')).join('-')
const handle=n=>'orca_session_id:'+sid(n)
const denied={ok:false}
const full={activity:true,usage:true,turns:true,files:true,plans:true,archive:true}
const now=Date.now()-500
const project=(key,n)=>({hostId:'local',worktreeId:'worktree:'+key,displayName:'Fog '+n,
  isActive:n===1,path:'/virtual/'+key,agents:[{orcaSessionId:sid(n),agentType:'codex'}]})
const bot={name:'Larkspur',id:'raw-actor',agent:'kimi'}
const work={uid:'raw-item',number:864,title:'Palette',workspaceId:'fog-a',assignee:{botId:bot.id,name:bot.name},
  chat:{id:sid(3)},status:'done',closedAt:now,links:[{kind:'file',ref:'sketch/Swatch.md'}]}
function fixture({write=true}={}){
  const db=new Map(),calls=[],requests=[],actions=[]
  const raw={
    worktrees:[project('fog-a',1),project('fog-b',2)],bots:[{...bot}],items:[structuredClone(work)],
    workers:[],chats:[{id:sid(3),home:false,closed:false},{id:sid(4),home:true,closed:false}],
    messages:[{id:'msg_raw',from_handle:handle(1),to_handle:handle(3),type:'handoff',
      created_at:new Date(now).toISOString(),body:'Private prose'}]
  }
  const storage={
    async get(k){calls.push(['get',k]);return structuredClone(db.get(k))},
    async set(k,v){calls.push(['set',k]);db.set(k,structuredClone(v))},
    async delete(k){calls.push(['delete',k]);db.delete(k)}
  }
  const context={workspaceId:'worktree:fog-a'}
  const host={
    has:method=>['workspace.list','workspace.open'].includes(method),
    async call(method,args){
      if(method==='workspace.list')return {workspaces:raw.worktrees.map(w=>({...w,id:w.worktreeId}))}
      if(method==='workspace.readContext')return context
      if(method==='workspace.open'){actions.push([method,args]);return {opened:true}}
      throw Error('unknown host action')
    }
  }
  async function query(args){
    const cmd=args.slice(0,2).join(' ')
    requests.push(cmd)
    if(cmd==='bot chats'&&args[2]==='open'){actions.push(args);return {focused:true,opened:true}}
    if(cmd==='bot chats')return {bot:bot.name,chats:raw.chats}
    const k=new Map([['worktree ps','worktrees'],['bot list','bots'],['bot item','items'],
      ['orchestration inbox','messages'],['orchestration worker-list','workers']]).get(cmd)
    if(!k)throw Error('unexpected CLI operation')
    return {[k]:structuredClone(raw[k])}
  }
  const deps={
    query,
    collect:(h,s)=>collect(h,s,query),
    open:(h,t)=>openTarget(h,t,query),
    async turnLinks(){requests.push('turns');return []},
    async measure(scope){
      requests.push('usage')
      const {project,actor,id}=scope.marks[0]
      return {totals:[{project,actor,tokens:27,nanoUsd:null,pricedTokens:0,providers:['codex'],models:[],turns:1}],
        events:[{id,tokens:27,nanoUsd:null,group:1}],missing:0,mixed:0,available:true}
    },
    async plan(root){
      requests.push('plan')
      if(root===raw.worktrees[0].path)return {version:1,stages:[
        {name:'Drawing',owner:bot.name,weight:1,progress:100,item:864},
        {name:'Outline',owner:bot.name,weight:3,progress:20,files:[{path:'ink/Proof.pdf',version:'Initial'}]}
      ]}
    },
    async stat(root,path){requests.push(['stat',root,path]);return path.includes('missing')?null:{
      kind:path.split('.').at(-1),modified:path.endsWith('pdf')?now:now-1,size:33}},
    async preview(...args){actions.push(['preview',...args]);return {ok:true}},
    async reveal(...args){actions.push(['reveal',...args]);return {ok:true}}
  }
  const orca={storage,host,grantedCapabilities:['workspace:read','storage:own',...(write?['workspace:write']:[])]}
  const api=service(orca,deps)
  const configure=async(settings=full)=>assert.deepEqual(await api.configure({settings}),{ok:true})
  return {api,raw,orca,db,context,deps,requests,calls,actions,configure}
}

function paged(f,read){
  const query=async args=>{
    if(args[1]!=='worker-list'&&args[1]!=='item')return f.deps.query(args)
    const base=args[1]==='worker-list'?['orchestration','worker-list','--full','--limit','100']:
      ['bot','item','list','--bot',bot.name,'--all','--limit','100']
    assert.deepEqual(args.slice(0,base.length),base)
    const tail=args.slice(base.length)
    if(tail.length){assert.equal(tail[0],'--cursor');assert.equal(tail.length,2)}
    return read(args[1],tail[1])
  }
  f.deps.collect=(h,s)=>collect(h,s,query)
}
test('a second dispatch page and a second item page restore location and let the archive advance',async()=>{
  const f=fixture()
  await f.configure({activity:true,archive:true})
  const dispatch={dispatchId:'later',resource:{worktreeId:'fog-b'}}
  const item={...work,links:[{kind:'dispatch',ref:'later'}]}
  const calls=[]
  paged(f,(key,cursor)=>{
    calls.push([key,cursor])
    if(key==='item')return cursor?{items:[item],nextCursor:null}:{items:[],nextCursor:'item-pointer'}
    return cursor?{workers:[dispatch],page:{hasMore:false,nextCursor:null}}:
      {workers:Array.from({length:100},(_,i)=>({dispatchId:'first-'+i})),page:{hasMore:true,nextCursor:'worker-pointer'}}
  })
  const v=await f.api.snapshot()
  assert.deepEqual(calls,[['worker-list',undefined],['worker-list','worker-pointer'],['item',undefined],['item','item-pointer']])
  assert.deepEqual(v.flags,[])
  assert.equal(v.gaps,undefined)
  assert.equal(v.tasks[0].project,v.projects[0].id)
  assert.deepEqual(v.tasks[0].locations,[v.projects[1].id])
  assert.equal(f.db.size,2)
  assert.doesNotMatch(JSON.stringify(v),/worker-pointer|item-pointer|first-99/)
})
test('a broken continuation preserves the first page, stops safely and retries next refresh',async()=>{
  for(const [reason,next] of [
    ['read',()=>{throw Error('private diagnostic')}],
    ['cursor',()=>({workers:[],page:{hasMore:true,nextCursor:'opaque-page'}})],
    ['cursor',()=>({workers:[],hasMore:true})],
    ['limit',n=>({workers:[],nextCursor:'more-'+n})]
  ]){
    const f=fixture()
    await f.configure({activity:true,archive:true})
    let count=0,recovered=false
    paged(f,(key,cursor)=>{
      if(key==='item')return {items:[{...work,links:[{kind:'dispatch',ref:'link'}]}]}
      count++
      if(!cursor)return {workers:[{dispatchId:'link',resource:{worktreeId:'fog-b'}}],page:{hasMore:true,nextCursor:'opaque-page'}}
      if(recovered)return {workers:[],page:{hasMore:false,nextCursor:'unused'}}
      return next(count)
    })
    const v=await f.api.snapshot()
    assert.deepEqual(v.flags,['partial'])
    assert.deepEqual(v.gaps,[{source:'workers',reason}])
    assert.equal(count,reason==='limit'?20:2)
    assert.deepEqual(v.tasks[0].locations,[v.projects[1].id])
    assert.doesNotMatch(JSON.stringify(v),/opaque-page|private diagnostic/)
    assert.equal(f.db.size,1)
    recovered=true
    assert.deepEqual((await f.api.snapshot()).flags,[])
    assert.equal(f.db.size,2)
  }
})
test('stable overlap is counted once and inconsistent overlap cannot claim either project',async()=>{
  for(const conflict of [false,true]){
    const f=fixture()
    await f.configure({activity:true})
    paged(f,(key,cursor)=>{
      const place=cursor&&conflict?'fog-b':'fog-a'
      const nextCursor=cursor?null:'next'
      if(key==='item')return {items:[{...work,workspaceId:place}],nextCursor}
      return {workers:[{dispatchId:'retained',resource:{worktreeId:place}}],page:{nextCursor}}
    })
    const v=await f.api.snapshot()
    assert.equal(v.tasks.length,conflict?0:1)
    assert.deepEqual(v.flags,conflict?['partial']:[])
    if(conflict)assert.deepEqual(v.gaps.map(g=>g.source).sort(),['items','workers'])
  }
})
test('an unpaged inbox reports only a confirmed overflow and never sends a cursor',async()=>{
  for(const extra of [0,1]){
    const raw=await collect(null,{activity:true},async args=>{
      if(args[1]==='inbox'){
        assert.deepEqual(args,['orchestration','inbox','--full','--limit','2049'])
        return {messages:Array(2048+extra).fill({})}
      }
      return {bots:[],worktrees:[],workers:[]}
    })
    assert.equal(raw.messages.length,2048)
    assert.deepEqual(raw.gaps,extra?[{source:'messages',reason:'limit'}]:[])
  }
})

test('Panel exposes only named RPCs and defaults to local discovery',async()=>{
  const f=fixture(),methods=[]
  activate({...f.orca,panels:{handle:name=>methods.push(name)}})
  assert.deepEqual(methods.sort(),['configure','follow','navigate','preview','reveal','snapshot'])
  const v=await f.api.snapshot()
  assert.deepEqual(f.requests.sort(),['bot list','worktree ps'])
  assert.equal(v.projects.length,2)
  assert.equal(v.people.length,3)
  assert.deepEqual([v.tasks,v.events,v.files],[[],[],[]])
  assert.deepEqual(v.settings,defaults)
  assert.equal(v.usage,undefined)
  assert.equal(v.history,undefined)
  assert.deepEqual(f.calls.map(([op])=>op),['get'])
  assert.equal(f.db.size,0)
})

test('Only explicit booleans enable features. Disabling activity also disables turns, usage and archive',async()=>{
  const f=fixture()
  await f.configure({activity:'true',turns:true,usage:true,archive:true,files:1,plans:'true',custom:true})
  assert.deepEqual((await f.api.snapshot()).settings,defaults)
  assert.deepEqual(f.requests.sort(),['bot list','worktree ps'])
  await f.configure()
  const v=await f.api.snapshot()
  assert.ok(f.requests.includes('usage')&&f.requests.includes('turns'))
  assert.equal(v.usage.totals[0].project,v.active)
  assert.equal(v.events[0].usage.tokens,27)
  assert.equal(v.events[0].usage.id,v.events[0].id)
  assert.equal(f.db.size,2)
  await f.configure({activity:false,plans:false,files:false})
  assert.equal(f.db.size,1)
  f.requests.length=0
  const next=await f.api.snapshot()
  assert.deepEqual(next.settings,defaults)
  assert.deepEqual(f.requests.sort(),['bot list','worktree ps'])
})

test('Screen privacy replaces identifiers and titles everywhere and blocks file and navigation actions',async()=>{
  const f=fixture()
  await f.configure({...full,mask:true})
  const v=await f.api.snapshot()
  const projected=JSON.stringify(v)
  for(const fragment of ['Fog ','fog-a','fog-b','raw-','Private prose','Palette','Larkspur','Drawing','Outline',
    'Swatch','Proof','Initial','/virtual/',sid(1),sid(3),'msg_raw'])assert.ok(!projected.includes(fragment),fragment)
  assert.equal(v.tasks[0].num,null)
  assert.ok(v.projects.every(p=>p.stages.every(s=>!s.owner)))
  assert.ok(v.files.length&&v.files.every(file=>!file.revision))
  assert.deepEqual(await f.api.navigate({ref:v.events[0].target}),denied)
  assert.deepEqual(await f.api.preview(v.files[0]),denied)
  assert.deepEqual(await f.api.reveal(v.files[0]),denied)
  assert.deepEqual(f.actions,[])
})

test('Outputs follow weighted plans, retain item links and expose only scoped file references',async()=>{
  const f=fixture()
  await f.configure({activity:true,files:true,plans:true})
  const v=await f.api.snapshot(),[a,b]=v.projects
  assert.equal(a.percent,40)
  assert.equal(a.mode,'plan')
  assert.equal(b.mode,'items')
  assert.equal(b.percent,null)
  assert.deepEqual(v.files.map(x=>x.name),['Proof.pdf','Swatch.md'])
  assert.deepEqual(a.stages.map(s=>s.files),[[v.files[1].id],[v.files[0].id]])
  assert.ok(v.files.every(file=>file.project===a.id&&file.actor===v.tasks[0].actor))
  assert.ok(!JSON.stringify(v).includes('/virtual/'))
  for(const fn of [f.api.preview,f.api.reveal])for(const id of ['ink/Proof.pdf',v.tasks[0].id,b.ref,null])
    assert.deepEqual(await fn({id}),denied)
  assert.deepEqual(await f.api.preview({id:v.files[0].id,page:2,root:'other',relative:'arbitrary.pdf'}),{ok:true})
  assert.deepEqual(await f.api.reveal(v.files[1]),{ok:true})
  assert.deepEqual(f.actions,[['preview','/virtual/fog-a','ink/Proof.pdf',2],['reveal','/virtual/fog-a','sketch/Swatch.md']])
  await f.configure({files:false})
  assert.deepEqual(await f.api.reveal(v.files[0]),denied)
  const next=await f.api.snapshot()
  assert.equal(next.files.length,0)
  assert.equal(next.projects[0].percent,40)
  assert.deepEqual(await f.api.preview(v.files[0]),denied)
})

test('Shared project roots require a per-project plan. Invalid, absent, hidden and out-of-root files are omitted',async()=>{
  const f=fixture()
  f.raw.worktrees[1].path=f.raw.worktrees[0].path
  await f.configure({plans:true,files:true})
  const v=await f.api.snapshot(),[a,b]=v.projects
  assert.ok(v.projects.every(p=>p.planError&&!p.stages.length))
  assert.equal(v.files.length,0)
  f.deps.plan=async()=>({version:1,workspaces:{
    [a.id]:{stages:[{name:'Only A',weight:3,state:'active',
      files:['missing.pdf','../../away.md','/virtual/away.md','.hidden/leaf.txt','safe.pdf']}]},
    [b.id]:{stages:[{name:'Only B',weight:0,progress:120}]}
  }})
  const next=await f.api.snapshot()
  assert.equal(next.projects[0].partial,true)
  assert.equal(next.projects[1].planError,true)
  assert.deepEqual(next.files.map(f=>[f.project,f.name]),[[a.id,'safe.pdf']])
  assert.deepEqual(f.requests.filter(Array.isArray).map(r=>r[2]).sort(),['missing.pdf','safe.pdf'])
  assert.deepEqual(next.projects[0].stages[0].files,[next.files[0].id])
})

test('Navigation requires workspace write and user preference. Unknown routes cannot trigger host actions',async()=>{
  for(const write of [false,true]){
    const f=fixture({write})
    await f.configure({navigate:!write,activity:true})
    const v=await f.api.snapshot()
    assert.equal(v.canNavigate,write)
    assert.deepEqual(await f.api.follow(),{project:v.active})
    f.context.workspaceId='worktree:absent'
    assert.deepEqual(await f.api.follow(),{project:null})
    for(const ref of [v.active,v.projects[0].ref,v.events[0].target,v.tasks[0].ref])
      assert.deepEqual(await f.api.navigate({ref}),denied)
    assert.deepEqual(f.actions,[])
  }
})

test('Folders created or removed during use trigger a new snapshot and preserve the surviving workspace',async()=>{
  const f=fixture(),before=await f.api.snapshot()
  const extra={...project('fog-c',3),displayName:'Fog 1',path:f.raw.worktrees[0].path}
  f.raw.worktrees.push(extra)
  f.context.workspaceId=extra.worktreeId
  assert.deepEqual(await f.api.follow(),{project:null,refresh:true})
  const after=await f.api.snapshot()
  assert.equal(after.projects.length,3)
  assert.equal(after.projects[0].id,before.projects[0].id)
  assert.notEqual(after.projects[0].name,after.projects[2].name)
  assert.deepEqual(await f.api.follow(),{project:after.projects[2].id})
  f.raw.worktrees.pop()
  f.context.workspaceId='worktree:fog-a'
  assert.deepEqual(await f.api.follow(),{project:null,refresh:true})
  assert.equal((await f.api.snapshot()).projects.length,2)
  assert.deepEqual(await f.api.follow(),{project:before.projects[0].id})
  assert.deepEqual(f.actions,[])
})

test('Two main branches follow verified local identities without publishing selectors or paths',async()=>{
  const f=fixture()
  for(const [i,w] of f.raw.worktrees.entries()){
    const identity='wt2:local:'+sid(70+i)
    Object.assign(w,{displayName:'main',repo:i?'Meadow':'Cirrus',isMainWorktree:true,
      identity:{key:identity},address:{environment:'local',worktree:'identity:'+identity}})
  }
  const previous=f.orca.host.call
  f.orca.host.call=async(method,args)=>method==='workspace.list'
    ? {workspaces:f.raw.worktrees.map(w=>({id:'worktree:'+w.address.worktree,hostId:'local',name:'main',path:w.path}))}
    : previous(method,args)
  const v=await f.api.snapshot()
  assert.deepEqual(v.projects.map(p=>p.name),['Cirrus','Meadow'])
  assert.doesNotMatch(JSON.stringify(v),/wt2:local|fog-[ab]|virtual/)
  f.context.workspaceId='worktree:'+f.raw.worktrees[1].identity.key
  assert.deepEqual(await f.api.follow(),{project:v.projects[1].id})
  assert.deepEqual(await f.api.navigate({ref:v.projects[1].ref}),{ok:true})
  assert.equal(f.actions[0][1].workspaceId,'worktree:'+f.raw.worktrees[1].address.worktree)
  delete f.context.workspaceId
  assert.deepEqual(await f.api.follow(),{project:v.projects[0].id})
  f.raw.worktrees[1].isActive=true
  assert.deepEqual(await f.api.follow(),{project:null})
  assert.equal((await f.api.snapshot()).active,null)
  f.raw.worktrees[0].isActive=false
  f.context.hostId='remote'
  assert.deepEqual(await f.api.follow(),{project:null})
})

test('Bot, project and event links are resolved by the worker and revalidated on every click',async()=>{
  const f=fixture()
  await f.configure({activity:true})
  const v=await f.api.snapshot(),[e]=v.events
  for(const ref of [undefined,'fog-a',sid(3),v.active,v.tasks[0].actor])
    assert.deepEqual(await f.api.navigate({ref}),denied)
  assert.deepEqual(await f.api.navigate({ref:e.source}),{ok:true})
  assert.deepEqual(await f.api.navigate({ref:e.target,session:sid(4)}),{ok:true,home:false})
  assert.deepEqual(await f.api.navigate({ref:v.people[0].ref}),{ok:true,home:true})
  f.raw.chats[0].closed=true
  f.raw.worktrees[0].path='/virtual/replaced'
  assert.deepEqual(await f.api.navigate({ref:e.source}),denied)
  assert.deepEqual(await f.api.navigate({ref:e.target}),denied)
  f.raw.bots.push({...bot,id:'ambiguous'})
  assert.deepEqual(await f.api.navigate({ref:v.people[0].ref}),denied)
  assert.deepEqual(f.actions,[['workspace.open',{workspaceId:'worktree:fog-a'}],
    ...[3,4].map(n=>['bot','chats','open',sid(n),'--bot',bot.name,'--focus'])])
})

test('Refresh failure drops all previous routes and file references without exposing raw errors',async()=>{
  const f=fixture()
  await f.configure({activity:true,files:true})
  const v=await f.api.snapshot()
  f.deps.collect=async()=>{throw Error('private failure detail')}
  assert.deepEqual(await f.api.snapshot(),denied)
  assert.deepEqual(await f.api.follow(),{project:null})
  assert.deepEqual(await f.api.navigate({ref:v.events[0].target}),denied)
  assert.deepEqual(await f.api.preview(v.files[0]),denied)
  assert.deepEqual(await f.api.reveal(v.files[0]),denied)
  assert.deepEqual(f.actions,[])
})

test('Pinning a task cannot remap relative files to another project, move usage, or persist private names',async()=>{
  const f=fixture()
  await f.configure({activity:true,files:true,usage:true})
  const v=await f.api.snapshot(),task=v.tasks[0].id,project=v.projects[1].id
  assert.deepEqual(await f.api.configure({task,project:'fog-b'}),denied)
  assert.deepEqual(await f.api.configure({task:'raw-item',project}),denied)
  assert.deepEqual(await f.api.configure({task,project}),{ok:true})
  f.requests.length=0
  const restored=service(f.orca,f.deps)
  const next=await restored.snapshot()
  assert.equal(next.tasks[0].project,project)
  assert.equal(next.tasks[0].auto,v.active)
  assert.deepEqual(next.usage,v.usage)
  assert.deepEqual(next.events,v.events)
  assert.deepEqual(next.files,[])
  assert.ok(!f.requests.some(Array.isArray))
  assert.deepEqual([...f.db.values()][0].pins,{[task]:project})
  assert.deepEqual(await restored.configure({task,project:null}),{ok:true})
  assert.deepEqual((await restored.snapshot()).files,v.files)
})

test('Archive keeps only opaque completion fields and reset clears all saved data',async()=>{
  const f=fixture()
  await f.configure({activity:true,archive:true})
  const v=await f.api.snapshot(),{id,actor,project,at}=v.tasks[0]
  const rows=[{id,actor,project,at}]
  assert.deepEqual([...f.db.values()].find(Array.isArray),rows)
  f.raw.items=[]
  assert.deepEqual((await f.api.snapshot()).history,rows)
  f.raw.bots=[]
  assert.deepEqual((await f.api.snapshot()).history,[])
  assert.deepEqual(await f.api.configure({reset:true}),{ok:true})
  assert.equal(f.db.size,0)
  assert.deepEqual((await f.api.snapshot()).settings,defaults)
})

test('Expired archive rows and arbitrary extra fields cannot reach the panel',()=>{
  const view={tasks:[],projects:[{id:'p'}],people:[{id:'b'}]}
  const row={id:opaque('t',1),actor:'b',project:'p',at:now}
  const stale={...row,id:opaque('t',2),at:now-91*86400000}
  const list=updateArchive(view,[{...row,annotation:'private'},stale,{...stale,at:now+1},{...row,id:'bad'}],now)
  assert.deepEqual(list,[row])
  assert.deepEqual(view.history,[row])
})

test('Unavailable storage uses safe defaults. A rejected settings write cannot activate optional sources',async()=>{
  const f=fixture()
  f.orca.storage.get=f.orca.storage.set=async()=>{throw Error('private storage failure')}
  assert.deepEqual(await f.api.configure({settings:full}),denied)
  assert.deepEqual((await f.api.snapshot()).settings,defaults)
  assert.deepEqual(f.requests.sort(),['bot list','worktree ps'])
  assert.deepEqual(f.actions,[])
})

test('A published file can have a distinct completion percentage and an exact handoff',async()=>{
  const f=fixture()
  f.raw.items[0].description='msg_raw'
  f.deps.plan=async root=>root.endsWith('fog-a')?{version:1,stages:[{
    name:'Colour',weight:2,owner:bot.name,item:864,progress:60,
    files:[{path:'sketch/Swatch.md',progress:77,version:'v5'},{path:'bad.md',progress:130}]
  }]}:undefined
  await f.configure({activity:true,plans:true,files:true})
  const v=await f.api.snapshot(),a=v.files.find(x=>x.name==='Swatch.md')
  assert.equal(v.projects[0].percent,60)
  assert.equal(a.progress,77)
  assert.equal(a.revision,'v5')
  assert.equal(v.files.find(x=>x.name==='bad.md').progress,null)
  assert.equal(v.events[0].task,v.tasks[0].id)
  assert.equal(a.task,v.events[0].task)
  assert.equal(f.requests.filter(r=>Array.isArray(r)&&r[2]==='sketch/Swatch.md').length,1)
})
