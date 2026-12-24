import {createHash} from 'node:crypto'
import {sid,strip,workspaceKeys} from './local.mjs'
export const opaque=(prefix,...parts)=>prefix+createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0,24)
export const time=n=>Number.isSafeInteger(n)&&n>0&&n<8640000000000000?n:0
export function label(value,fallback='',limit=64){
  if(typeof value!=='string')return fallback
  let s=value.normalize('NFKC').replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/gu,' ').trim()
  if(!s||/(?:https?:\/\/|file:\/\/|[A-Z]:\\|(?:^|[\s("'=])(?:\/|~\/)|\/(?:Users|home|private|Volumes|tmp)\/|[^\s@]+@[^\s@]+\.[^\s@]+|[A-Za-z0-9_-]{30,}|[a-f0-9]{8}-[a-f0-9]{4}-|(?:bearer|passw(?:or)?d|secret|api[_ -]?key|token|密码|密钥|凭据)\s*[:= ]|\d{9,}|sk-[\w-]{8,})/iu.test(s))return fallback
  return [...s].slice(0,limit).join('')
}
const agents=new Set(['codex','kimi','antigravity','claude','deepseek','cursor','gemini'])
const provider=n=>n==='dsh'?'deepseek':n==='claude-code'?'claude':agents.has(n)?n:''
const session=h=>typeof h==='string'&&h.startsWith('orca_session_id:')?sid(h):null
const unique=s=>s?.size===1?s.values().next().value:null
function add(map,key,value){
  if(!key||!value)return
  if(!map.has(key))map.set(key,new Set())
  map.get(key).add(value)
}
const state=w=>{
  const states=[w.sidebarStatus?.state,w.status,...(w.agents||[]).filter(a=>a&&!a.interrupted).map(a=>a.state)]
  return states.includes('working')?'working':states.some(n=>['waiting','permission','blocked'].includes(n))?'waiting':'idle'
}
const statuses={done:'done',completed:'done',waiting:'waiting',blocked:'waiting',in_progress:'active',working:'active',cancelled:'canceled',canceled:'canceled'}
const status=s=>typeof s==='string'&&Object.hasOwn(statuses,s)?statuses[s]:'planned'
const runTarget=m=>typeof m.run_id==='string'&&m.run_id!==''&&m.run_id!=='run_unbound'&&m.to_handle==='run:'+m.run_id
const local=w=>w?.hostId==='local'&&!w.isArchived&&strip(w.worktreeId)
export function build(raw,{groups=[],pins={}}={}){
  const view={projects:[],people:[],tasks:[],events:[],active:null,flags:[...(raw.flags||[])]}
  const routes=new Map(),roots=new Map(),files=new Map(),workspaces=new Map(),botMap=new Map(),byName=new Map()
  const botOwners=new Map(),projectOwners=new Map(),sessions=[],marks=[],homes=new Map(),choices=new Map()
  const tasks=new Map(),items=new Map(),messages=new Map()
  function route(target,...keys){
    const ref=opaque('r',...keys)
    routes.set(ref,target)
    return ref
  }
  for(const b of raw.bots){
    if(!b?.id||!b.name||botMap.has(b.id))continue
    const actor=opaque('b',b.id)
    const who={id:actor,name:label(b.name,'Bot '+(botMap.size+1),34),ai:provider(b.agent),state:'idle',paused:b.paused===true}
    who.ref=route({bot:{name:b.name,id:b.id}},actor)
    botMap.set(b.id,who);add(byName,b.name,actor)
    view.people.push(who)
  }
  const bots=new Map(view.people.map(p=>[p.id,p]))
  for(const c of raw.chats||[])add(botOwners,sid(c.id),botMap.get(c.bot)?.id)
  const rows=raw.workspaces.filter(local)
  const active=raw.workspaces.filter(w=>w?.isActive===true)
  for(const w of rows){
    const key=strip(w.worktreeId)
    if(w.botHome){
      const owner=unique(byName.get(w.bot))
      if(!owner)continue
      const b=bots.get(owner)
      b.state=state(w);homes.set(key,owner)
      for(const a of w.agents||[])add(botOwners,sid(a.orcaSessionId),owner)
      continue
    }
    if(workspaces.has(key)||rows.filter(v=>strip(v.worktreeId)===key).length>1)continue
    const project=opaque('p',key)
    const title=w.isMainWorktree&&['main','master'].includes(w.displayName)?label(w.repo,'',42):''
    const p={id:project,name:title||label(w.displayName,'工作区 '+(view.projects.length+1),42),agent:opaque('a',key),
      members:[],state:state(w),stages:[],owner:unique(byName.get(w.bot)),ref:route({workspace:key,path:w.path,aliases:workspaceKeys(w)},project)}
    if(w.isActive&&active.length===1)view.active=project
    view.projects.push(p);workspaces.set(key,p)
    if(typeof w.path==='string')roots.set(project,w.path)
    const running=new Set()
    for(const a of w.agents||[]){
      if(!a||a.parentPaneKey||a.subagentObservation===true)continue
      const id=sid(a.orcaSessionId)
      if(id)add(projectOwners,id,project)
      if(provider(a.agentType))running.add(provider(a.agentType))
    }
    p.ai=unique(running)||''
    view.people.push({id:p.agent,name:p.name+' · AI',state:p.state,ai:p.ai,project,ref:p.ref})
    p.members.push(p.agent)
    if(p.owner)p.members.push(p.owner)
  }
  const projects=new Map(view.projects.map(p=>[p.id,p]))
  for(const collection of [view.projects,view.people]){
    const same=new Map()
    for(const row of collection)add(same,row.name,row.id)
    for(const row of collection)if(same.get(row.name).size>1)row.name+=' · '+row.id.slice(-4)
  }
  const pick=(project,actor,chat,at)=>{
    if(!project||!actor||!sid(chat))return
    const k=project+'|'+actor,old=choices.get(k)
    if(!old||at>old.at)choices.set(k,{at,chat})
    else if(at===old.at&&chat!==old.chat)old.chat=null
  }
  const actorRoute=(actor,chat)=>{
    if(!bots.has(actor))return view.people.find(p=>p.id===actor)?.ref
    const fallback=bots.get(actor).ref
    if(!chat||unique(botOwners.get(chat))!==actor)return fallback
    return route({...routes.get(fallback),session:chat},actor,chat)
  }
  const dispatch=new Map()
  for(const w of raw.workers||[]){
    if(w.coordinatedFrom||!w.dispatchId)continue
    const key=strip(w.resource?.worktreeId||w.projection?.workspace?.id)
    add(dispatch,w.dispatchId,workspaces.get(key)?.id||homes.get(key))
  }
  for(const i of raw.items||[]){
    const actor=botMap.get(i?.assignee?.botId)?.id
    if(!i?.uid||!actor||tasks.has(i.uid))continue
    const chat=sid(i.chat?.id)
    add(botOwners,chat,actor)
    const id=opaque('t',i.uid)
    const n=Number.isSafeInteger(i.number)?i.number:null
    const refs=new Set([i.description,i.doneMeans].filter(x=>typeof x==='string').join(' ').match(/msg_[a-zA-Z0-9_-]+/g)||[])
    const places=new Set()
    for(const l of i.links||[])if(l?.kind==='dispatch'){
      const found=unique(dispatch.get(l.ref))
      if(found)places.add(found)
    }
    const t={id,actor,num:n,name:label(i.title,n?'事项 #'+n:'未命名事项',88),status:status(i.status),
      at:time(i.closedAt)||time(i.lastActivityAt)||time(i.updatedAt)||time(i.createdAt),locations:[...places],project:null}
    tasks.set(i.uid,{t,i,chat,refs})
    items.set(id,i)
  }
  const parties=new Map()
  for(const [chat,names] of botOwners){
    const actor=unique(names)
    if(actor&&!projectOwners.has(chat))parties.set(chat,actor)
  }
  for(const [chat,members] of projectOwners){
    if(botOwners.has(chat)||!unique(members))continue
    const p=projects.get(unique(members))
    parties.set(chat,p.agent)
    sessions.push({session:chat,project:p.id,actor:p.agent})
  }
  // Credit only evidence tied to this exchange. Neither a chat, a shared
  // checkout, a project manager nor a worker execution site owns a handoff.
  const candidates=new Map(),peers=new Map(),duplicates=new Set(),destinations=new Map()
  for(const task of tasks.values())for(const l of task.i.links||[])if(l?.kind==='dispatch'&&l.ref)add(destinations,'dispatch:'+l.ref,task)
  for(const m of raw.messages||[]){
    if(!m?.id||!['handoff','question','status'].includes(m.type)||!time(Date.parse(m.created_at)))continue
    if(messages.has(m.id))duplicates.add(m.id)
    messages.set(m.id,m)
  }
  for(const id of duplicates)messages.delete(id)
  function connect(id,a,b){
    if(!a||!b||a===b||!parties.has(a)||!parties.has(b))return
    peers.set(id,{a,b})
    for(const s of [a,b])if(!botOwners.has(s))add(candidates,id,unique(projectOwners.get(s)))
  }
  for(const m of messages.values()){
    const a=session(m.from_handle),b=session(m.to_handle)
    if(!a||!parties.has(a))continue
    const linked=unique(destinations.get(m.to_handle))
    if(!b&&linked&&linked.chat===a&&linked.t.actor===parties.get(a)){
      linked.refs.add(m.id)
      // Dispatch endpoints are evidence for the item, not an invented recipient.
      peers.set(m.id,{a,b:null})
      continue
    }
    if(b)connect(m.id,a,b)
  }
  // An answer from a different run needs a matching task dispatch
  // in the same sender's completed turn.
  const receipts=new Map(),replies=new Map()
  for(const ids of groups){
    const proof=ids.map(id=>messages.get(id)).filter(m=>m&&peers.get(m.id)?.b===null)
    for(const id of ids){
      const r=messages.get(id)
      if(r?.type!=='status'||!runTarget(r))continue
      for(const p of proof)if(p.from_handle===r.from_handle)add(receipts,id,p.run_id)
    }
  }
  // Collect *all* replies before inferring a recipient. A second sender
  // vetoes the inference regardless of input order or run boundary.
  for(const r of messages.values()){
    const q=messages.get(r.thread_id)
    if(r.type!=='status'||!q||q.type==='status'||r.from_handle===q.from_handle||
       Date.parse(r.created_at)<Date.parse(q.created_at))continue
    const same=q.run_id===r.run_id
    if(same&&runTarget(r)&&q.to_handle===r.from_handle){
      connect(r.id,session(r.from_handle),session(q.from_handle))
      continue
    }
    if(!runTarget(q))continue
    const direct=same&&(r.to_handle===q.from_handle||r.to_handle===q.to_handle)
    const cross=!same&&q.type==='handoff'&&runTarget(r)&&receipts.get(r.id)?.has(q.run_id)
    if((direct||cross)&&session(r.from_handle))add(replies,q.id,r)
  }
  for(const [id,rows] of replies){
    const a=session(messages.get(id).from_handle),b=unique(new Set([...rows].map(r=>session(r.from_handle))))
    if(!b)continue
    connect(id,a,b)
    for(const r of rows)connect(r.id,b,a)
  }
  const threads=new Map()
  for(const [id,{a,b}] of peers){
    const m=messages.get(id),q=messages.get(m.thread_id),p=peers.get(m.thread_id)
    if(q&&p&&p.a===b&&p.b===a&&Date.parse(q.created_at)<=Date.parse(m.created_at)){
      add(threads,q.id,id);add(threads,q.id,q.id)
    }
  }
  function spread(links){
    for(const ids of links){
      const evidence=new Set()
      for(const id of ids)for(const k of candidates.get(id)||[])evidence.add(k)
      for(const id of ids)if(peers.has(id))for(const k of evidence)add(candidates,id,k)
    }
  }
  spread(threads.values())
  // A unique handoff and a reply by the delegating Bot in the same completed
  // turn can establish origin. Conflicting turns are excluded from billing.
  const validGroups=groups.map(ids=>ids.filter(id=>peers.has(id)))
    .filter(ids=>ids.length>1&&ids.every(id=>peers.get(id).a===peers.get(ids[0]).a))
  // Follow explicit replies and turn links to a fixed point, including
  // conflicting paths, so the processing order never picks a winner.
  const edges=new Map()
  for(const ids of [...threads.values(),...validGroups]){
    const list=[...ids]
    for(const id of list){add(edges,id,list[0]);add(edges,list[0],id)}
  }
  const seen=new Set()
  for(const root of edges.keys()){
    if(seen.has(root))continue
    const group=new Set([root])
    for(const next of group){
      seen.add(next)
      for(const id of edges.get(next)||[])group.add(id)
    }
    spread([group])
  }
  const eventItems=new Map()
  for(const {t,i,chat,refs} of tasks.values()){
    const evidence=new Set()
    for(const field of [i.worktreeId,i.workspaceId,i.chat?.workspaceId]){
      const k=workspaces.get(strip(field))?.id
      if(k)evidence.add(k)
    }
    for(const w of rows)if(w.linkedItems?.some(l=>l?.uid===i.uid&&l.uid)){
      const p=workspaces.get(strip(w.worktreeId))
      if(p)evidence.add(p.id)
    }
    const related=[]
    for(const id of refs){
      const p=peers.get(id)
      if(!chat||!p||parties.get(chat)!==t.actor||!(p.b===chat||p.a===chat))continue
      related.push(id)
      for(const k of candidates.get(id)||[])evidence.add(k)
    }
    t.auto=unique(evidence)
    t.project=projects.has(pins[t.id])?pins[t.id]:t.auto
    t.source=projects.has(pins[t.id])?'manual':t.auto?'evidence':evidence.size?'conflict':'unknown'
    t.ref=actorRoute(t.actor,chat)
    if(t.project){
      pick(t.project,t.actor,chat,t.at)
      projects.get(t.project).members.push(t.actor)
    }
    // Pins change the display only. Keep the original billing evidence.
    if(t.auto)for(const id of related){
      add(candidates,id,t.auto)
      if(t.auto===t.project)add(eventItems,id,t)
    }
    view.tasks.push(t)
  }
  spread(threads.values())
  for(const [id,{a,b}] of peers){
    const m=messages.get(id),at=Date.parse(m.created_at),from=parties.get(a),to=parties.get(b)
    const evidence=candidates.get(id),k=unique(evidence)
    if(!k||from===to)continue
    if(!to){marks.push({id:opaque('d',id),project:k,session:a,actor:from,at});continue}
    const p=projects.get(k)
    p.members.push(from,to)
    pick(k,from,a,at);pick(k,to,b,at)
    const e={id:opaque('e',id),project:k,from,to,at,type:m.type,source:actorRoute(from,a),target:actorRoute(to,b)}
    const task=unique(eventItems.get(id))
    if(task?.project===k)e.task=task.id
    view.events.push(e)
    marks.push({id:e.id,project:k,session:a,actor:from,at})
  }
  // Ambiguous transfers must veto a second, otherwise unique claim for their turn.
  for(const [id,{a}] of peers){
    const proof=candidates.get(id)
    if(proof?.size>1)for(const project of proof)marks.push({id:opaque('m',id,project),project,session:a,actor:parties.get(a),at:Date.parse(messages.get(id).created_at)})
  }
  view.events.sort((a,b)=>a.at-b.at)
  view.tasks.sort((a,b)=>b.at-a.at)
  for(const p of view.projects){
    p.members=[...new Set(p.members)]
    p.links=Object.fromEntries(p.members.map(actor=>[actor,actorRoute(actor,choices.get(p.id+'|'+actor)?.chat)]))
  }
  view.files=[]
  return {view,routes,roots,items,workspaces,meter:{sessions,marks}}
}
