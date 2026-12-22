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
export async function collect(host,settings,query=local){
  const flags=new Set()
  async function rows(args,key){
    try{
      const value=await query(args)
      if(!Array.isArray(value?.[key]))throw Error()
      if(value.truncated||value.nextCursor||value.page?.nextCursor||value.hasMore)flags.add('partial')
      return value[key]
    }catch{flags.add(key);return []}
  }
  let list
  try{if(host?.has?.('workspace.list'))list=await host.call('workspace.list',{includeStatus:true})}catch{}
  if(list?.truncated)flags.add('partial')
  const [workspaces,bots,messages,workers]=await Promise.all([
    rows(['worktree','ps','--limit','200'],'worktrees'),rows(['bot','list'],'bots'),
    settings.activity?rows(['orchestration','inbox','--full','--limit','1000'],'messages'):[],
    settings.activity?rows(['orchestration','worker-list','--full','--limit','100'],'workers'):[]
  ])
  const localBots=bots.filter(b=>b&&nameOK(b.name)&&typeof b.id==='string'&&b.id&&
    (!b.hostId||b.hostId==='local')&&!b.server&&!b.remote&&!b.on&&(!b.environment||b.environment==='local'))
  const names=new Map()
  for(const b of localBots)names.set(b.name,(names.get(b.name)||0)+1)
  const items=[],chats=[]
  if(settings.activity){
    let i=0
    const until=Date.now()+14000
    const botWorker=async()=>{
      while(i<localBots.length){
        if(Date.now()>until){flags.add('partial');return}
        const b=localBots[i++]
        if(names.get(b.name)!==1){flags.add('ambiguous');continue}
        const [tasks,threads]=await Promise.all([
          rows(['bot','item','list','--bot',b.name,'--all','--limit','100'],'items'),
          rows(['bot','chats','--bot',b.name,'--all'],'chats')
        ])
        for(const t of tasks)if(t?.assignee?.botId===b.id&&t.assignee.name===b.name)items.push(t)
        for(const c of threads)if(sid(c?.id)&&!c.closed)chats.push({id:c.id,bot:b.id,home:c.home===true})
      }
    }
    await Promise.all(Array.from({length:3},botWorker))
  }
  const hostRows=(list?.workspaces||[]).filter(w=>w?.hostId==='local')
  if(!workspaces.length&&flags.has('worktrees'))for(const w of hostRows){
    if(typeof w.path!=='string'||w.path.includes('/.orca/bots/'))continue
    workspaces.push({worktreeId:w.id,displayName:w.name,path:w.path,hostId:'local',agents:[],status:w.status?.state})
  }
  return {workspaces,hostRows,bots:localBots,items,chats,messages,workers,flags:[...flags]}
}
export const strip=id=>typeof id==='string'?id.replace(/^worktree:/,''):''
export async function openTarget(host,target,query=local){
  if(!target)return {ok:false}
  try{
    if(target.workspace){
      if(!host?.has?.('workspace.open')||!host.has('workspace.list'))return {ok:false}
      const {workspaces,truncated}=await host.call('workspace.list',{})
      const found=workspaces.filter(w=>w.hostId==='local'&&strip(w.id)===target.workspace)
      if(truncated||found.length!==1||found[0].path!==target.path)return {ok:false}
      const r=await host.call('workspace.open',{workspaceId:found[0].id})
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
