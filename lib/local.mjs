import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {access,realpath} from 'node:fs/promises'

const run=promisify(execFile)
const candidates=['/Applications/Orca.app/Contents/Resources/bin/orca',
  join(homedir(),'Applications/Orca.app/Contents/Resources/bin/orca')]
const nameOK=n=>typeof n==='string'&&n.length>0&&n.length<=160&&!/^-|[\x00-\x1f\x7f]/u.test(n)
export const sid=v=>typeof v==='string'&&/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(v.replace(/^orca_session_id:/,''))?v.replace(/^orca_session_id:/,''):null
export async function local(argv){
  // Never use a shell or search the active project's PATH.
  for(const cli of candidates){
    try{await access(cli);if(await realpath(cli)!==cli)continue}catch{continue}
    const {stdout}=await run(cli,[...argv,'--environment','local','--json'],{
      cwd:homedir(),timeout:5000,maxBuffer:24*1024*1024,shell:false,
      env:{HOME:homedir(),LANG:'en_US.UTF-8',PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}
    })
    const data=JSON.parse(stdout)
    if(data?.ok===true&&data.result)return data.result
    break
  }
  throw new Error('CLI unavailable')
}
const inboxLimit=2048
export async function collect(host,settings,query=local,botIds=null){
  const flags=new Set(),gaps=new Map()
  // Only fixed source/reason codes leave the worker. No CLI error text,
  // Bot names, addresses, cursor contents or message bodies go to the panel.
  function incomplete(source,reason){
    flags.add('partial')
    if(!gaps.has(source))gaps.set(source,{source,reason})
  }
  const until=Date.now()+14000
  async function rows(args,key,maxPages=1){
    const result=[],seen=new Set()
    let cursor
    for(let page=0;page<maxPages;page++){
      if(page&&Date.now()>until){incomplete(key,'time');break}
      let value
      try{
        value=await query(page?[...args,'--cursor',cursor]:args)
        if(!Array.isArray(value?.[key]))throw Error()
      }catch{
        if(page)incomplete(key,'read')
        else flags.add(key)
        break
      }
      const chunk=value[key]
      // Inbox has no cursor or reliable total. One lookahead row distinguishes
      // an exact fit from a genuinely incomplete window.
      if(key==='messages'&&chunk.length>inboxLimit){
        incomplete(key,'limit')
        return chunk.slice(0,inboxLimit)
      }
      for(const row of chunk)result.push(row)
      // worker-list nests its continuation in page; bot item list does not.
      const more=value.page?.hasMore??value.hasMore
      cursor=value.page?.nextCursor??value.nextCursor
      if(!value.truncated&&more!==true&&(more===false||!cursor))break
      if(page+1>=maxPages){incomplete(key,'limit');break}
      if(typeof cursor!=='string'||!cursor||cursor.length>8192||/[\x00-\x1f\x7f]/u.test(cursor)||seen.has(cursor)){
        incomplete(key,'cursor');break
      }
      seen.add(cursor)
    }
    if(maxPages===1)return result
    // Concurrent updates can move a record over a page boundary. Do not
    // attribute conflicting versions of a dispatch/item to either project.
    const unique=new Map()
    for(const row of result){
      const id=key==='workers'?row?.dispatchId:row?.uid
      if(!id)continue
      if(!unique.has(id))unique.set(id,row)
      else if(JSON.stringify(unique.get(id))!==JSON.stringify(row)){
        unique.set(id,null)
        incomplete(key,'changed')
      }
    }
    return [...unique.values()].filter(Boolean)
  }
  let list
  try{if(host?.has?.('workspace.list'))list=await host.call('workspace.list',{includeStatus:true})}catch{}
  if(list?.truncated)incomplete('host','limit')
  const [workspaces,bots,messages,workers]=await Promise.all([
    rows(['worktree','ps','--limit','200'],'worktrees'),rows(['bot','list'],'bots'),
    settings.activity?rows(['orchestration','inbox','--full','--limit',String(inboxLimit+1)],'messages'):[],
    settings.activity?rows(['orchestration','worker-list','--full','--limit','100'],'workers',20):[]
  ])
  const eligible=bots.filter(b=>b&&nameOK(b.name)&&typeof b.id==='string'&&b.id&&
    (!b.hostId||b.hostId==='local')&&!b.server&&!b.remote&&!b.on&&(!b.environment||b.environment==='local'))
  const names=new Map()
  for(const b of eligible)names.set(b.name,(names.get(b.name)||0)+1)
  const localBots=botIds?eligible.filter(b=>botIds.includes(b.id)&&names.get(b.name)===1):eligible
  if(botIds&&localBots.length!==botIds.length)flags.add('profile')
  const items=[],chats=[]
  if(settings.activity){
    let i=0
    const botWorker=async()=>{
      while(i<localBots.length){
        if(Date.now()>until){incomplete('activity','time');return}
        const b=localBots[i++]
        if(names.get(b.name)!==1){flags.add('ambiguous');continue}
        const [tasks,threads]=await Promise.all([
          rows(['bot','item','list','--bot',b.name,'--all','--limit','100'],'items',10),
          rows(['bot','chats','--bot',b.name,'--all'],'chats')
        ])
        for(const t of tasks)if(t?.assignee?.botId===b.id&&t.assignee.name===b.name)items.push(t)
        for(const c of threads)if(sid(c?.id)&&!c.closed)chats.push({id:c.id,bot:b.id,home:c.home===true})
      }
    }
    await Promise.all(Array.from({length:3},botWorker))
  }
  const hostRows=(list?.workspaces||[]).filter(localHost)
  if(!workspaces.length&&flags.has('worktrees'))for(const w of hostRows){
    if(typeof w.path!=='string')continue
    workspaces.push({worktreeId:w.id,displayName:w.name,path:w.path,hostId:'local',agents:[],status:w.status?.state,isActive:w.isActive===true})
  }
  return {workspaces,hostRows,bots:localBots,items,chats,messages,workers,flags:[...flags],gaps:[...gaps.values()]}
}
export const strip=id=>typeof id==='string'?id.replace(/^worktree:/,''):''
function localHost(w){
  return w?.hostId==='local'&&!w.botHome&&!w.isArchived&&!!strip(w.id)&&
    !(typeof w.path==='string'&&w.path.includes('/.orca/bots/'))
}
// Keep CLI worktree IDs as the persistent keys for tasks, pins and history.
// Some Orca hosts expose a Git identity in place of the CLI ID in the UI.
export function workspaceKeys(w){
  const key=strip(w.worktreeId),ids=new Set([key,'id:'+key])
  const identity=w.identity?.key
  if(typeof identity==='string'&&identity.startsWith('wt2:local:')&&sid(identity.slice(10))&&
      w.address?.environment==='local'&&w.address.worktree==='identity:'+identity){
    ids.add(identity)
    ids.add(w.address.worktree)
  }
  return [...ids]
}
const stamp=rows=>JSON.stringify(rows.filter(localHost).map(w=>JSON.stringify([w.id,w.path,w.name,w.kind])).sort())
export function workspaceIndex(raw,workspaces){
  const entries=new Map()
  for(const row of raw.workspaces){
    if(row?.hostId!=='local'||row.botHome||row.isArchived)continue
    const project=workspaces.get(strip(row.worktreeId))
    if(!project)continue
    for(const alias of workspaceKeys(row)){
      entries.set(alias,entries.has(alias)?null:{id:project.id,path:row.path})
    }
  }
  return {entries,stamp:raw.hostRows?stamp(raw.hostRows):null}
}
export async function followProject(host,index,query=local){
  const empty={project:null}
  if(!index)return empty
  const ctx=await host.call('workspace.readContext',{})
  let list
  try{if(host.has?.('workspace.list'))list=await host.call('workspace.list',{})}catch{}
  const rows=Array.isArray(list?.workspaces)&&!list.truncated?list.workspaces:null
  if(rows&&index.stamp!==null&&stamp(rows)!==index.stamp)return {...empty,refresh:true}
  if(!ctx||ctx.hostId&&ctx.hostId!=='local')return empty
  let key=strip(ctx.workspaceId)
  if(!key){
    // Redacted contexts still have an exact local active row. Never guess by
    // branch label, project title or the folder used by a different workspace.
    const current=await query(['worktree','ps','--limit','200'])
    if(current.truncated||!Array.isArray(current.worktrees))return empty
    const active=current.worktrees.filter(w=>w?.isActive===true)
    if(active.length!==1||active[0].hostId!=='local'||active[0].isArchived||active[0].botHome)return empty
    key=strip(active[0].worktreeId)
    if(!key)return empty
    if(!index.entries.has(key))return {...empty,refresh:true}
  }
  if(!rows&&!index.entries.has(key))return {...empty,refresh:true}
  const entry=index.entries.get(key)
  if(!entry)return empty
  if(rows){
    const matches=rows.filter(w=>localHost(w)&&index.entries.get(strip(w.id))?.id===entry.id)
    if(matches.length!==1||matches[0].path!==entry.path)return empty
  }
  return {project:entry.id}
}
export async function matchingWorkspace(host,target){
  if(!target?.workspace||!host?.has?.('workspace.list'))return
  const {workspaces,truncated}=await host.call('workspace.list',{})
  const ids=new Set(target.aliases||[target.workspace])
  const found=workspaces.filter(w=>localHost(w)&&ids.has(strip(w.id)))
  if(!truncated&&found.length===1&&found[0].path===target.path)return found[0].id
}
export async function openTarget(host,target,query=local){
  if(!target)return {ok:false}
  try{
    if(target.workspace){
      if(!host?.has?.('workspace.open'))return {ok:false}
      const workspaceId=await matchingWorkspace(host,target)
      if(!workspaceId)return {ok:false}
      const r=await host.call('workspace.open',{workspaceId})
      return {ok:r?.opened===true}
    }
    const {bot,session}=target
    if(!nameOK(bot?.name)||session&&!sid(session))return {ok:false}
    const {bots}=await query(['bot','list'])
    const found=bots.filter(b=>b?.name===bot.name)
    if(found.length!==1||found[0].id!==bot.id)return {ok:false}
    const result=await query(['bot','chats','--bot',bot.name,'--all'])
    if(result.bot!==bot.name||result.truncated)return {ok:false}
    const hits=result.chats.filter(c=>session?sid(c.id)===session:c.home===true&&c.closed===false)
    if(hits.length!==1||hits[0].closed!==false||!sid(hits[0].id))return {ok:false}
    const out=await query(['bot','chats','open',sid(hits[0].id),'--bot',bot.name,'--focus'])
    return {ok:!!out&&out.opened!==false&&out.focused!==false,home:!session}
  }catch{return {ok:false}}
}
