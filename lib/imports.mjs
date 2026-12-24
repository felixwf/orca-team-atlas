// Optional local metadata, resolved entirely in the worker. A filename or
// shared checkout is never evidence of a workspace or a contributor.
import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {open,realpath,stat as fileStat} from 'node:fs/promises'
import {homedir} from 'node:os'
import {basename,extname,isAbsolute,join,resolve,sep} from 'node:path'
import {inspectFile,safePart} from './files.mjs'
import {opaque,label,time} from './graph.mjs'
import {strip} from './local.mjs'

const list=v=>Array.isArray(v)?v:[]
const text=v=>typeof v==='string'&&v.length>0&&v.length<=2048
const sha=/^[a-f0-9]{64}$/i
const percent=n=>Number.isFinite(n)&&n>=0&&n<=100?n:null
const verified=new Map()
const fingerprint=s=>[s.dev,s.ino,s.ctimeNs,s.mtimeNs,s.size].join(':')
const order=(a,b)=>b.at-a.at||a.id.localeCompare(b.id)
const actorKey=id=>text(id)?opaque('b',id):null
function location(root,path){
  const home=homedir()
  if(!text(root)||!text(path)||path.length>1024||!isAbsolute(root)||root!==resolve(root)||
    !root.startsWith(home+sep)||isAbsolute(path)||!path.split(sep).every(safePart)||
    !root.slice(home.length+1).split(sep).every(safePart))return
  return join(root,path)
}

// Cache only verified digests of immutable file versions, never their bytes.
// A changed inode or time forces a new check, including on a preview click.
async function digest(path,info){
  if(!info||info.size>512*1024*1024)return
  let f
  try{
    if(await realpath(path)!==path)return
    f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    const before=await f.stat({bigint:true})
    if(!before.isFile()||before.nlink!==1n||before.size!==BigInt(info.size)||before.uid!==BigInt(process.getuid()))return
    const key=fingerprint(before)
    if(verified.has(key))return verified.get(key)
    const hash=createHash('sha256')
    const buffer=Buffer.alloc(128*1024)
    let pos=0
    while(pos<info.size){
      const {bytesRead}=await f.read(buffer,0,Math.min(info.size-pos,buffer.length),pos)
      if(bytesRead===0)return
      hash.update(buffer.subarray(0,bytesRead))
      pos+=bytesRead
    }
    if(key!==fingerprint(await f.stat({bigint:true}))||await realpath(path)!==path||
       key!==fingerprint(await fileStat(path,{bigint:true})))return
    const result=hash.digest('hex')
    if(verified.size>=2048)verified.delete(verified.keys().next().value)
    verified.set(key,result)
    return result
  }catch{return}finally{await f?.close().catch(()=>{})}
}
export async function currentImport(ref){
  if(!ref)return false
  if(!Object.hasOwn(ref,'digest'))return true
  const path=location(ref.root,ref.relative)
  if(!path||!text(ref.digest)||!sha.test(ref.digest))return false
  return await digest(path,await inspectFile(ref.root,ref.relative))===ref.digest
}

function installPlans(graph,plans,actors,mask){
  const grouped=new Map(),bindings=new Map()
  for(const plan of plans){
    const p=graph.workspaces.get(strip(plan?.workspace))
    if(p)grouped.set(p,grouped.has(p)?null:plan)
  }
  for(const [p,plan] of grouped){
    const rows=list(plan?.stages),ids=new Set()
    if(!rows.length||rows.length>80||rows.some(row=>{
      if(!text(row?.id)||ids.has(row.id)||!label(row.name)||!Number.isFinite(row.weight)||
         row.weight<=0||row.weight>1e6||row.progress!=null&&percent(row.progress)===null||
         !['done','active','pending','blocked'].includes(row.state)||row.state==='done'&&row.progress!==100)return true
      ids.add(row.id)
      return false
    }))continue
    const stages=rows.map((row,i)=>{
      const ownerIds=list(row.owners).map(actorKey)
      const owners=[...new Set(ownerIds.filter(id=>actors.has(id)))]
      const primary=actors.get(ownerIds[0])
      for(const id of owners)if(!p.members.includes(id))p.members.push(id)
      const numbers=new Set(list(row.items).filter(Number.isSafeInteger))
      const tasks=graph.view.tasks.filter(t=>t.project===p.id&&numbers.has(t.num)&&owners.includes(t.actor))
      const task=tasks.length===1?tasks[0].id:undefined
      const stage={name:mask?'阶段 '+(i+1):label(row.name),weight:row.weight,progress:percent(row.progress),
        state:({done:'done',active:'active',pending:'planned',blocked:'waiting'})[row.state],
        actor:primary?.id||null,owners,owner:mask?'':primary?.name||'',files:[],task}
      return {stage,key:row.id,outputs:new Set(list(row.outputs).filter(text)),tasks:new Set(tasks.map(t=>t.id))}
    })
    bindings.set(p.id,stages)
    p.stages=stages.map(b=>b.stage)
    p.mode='plan'
    delete p.planError
    p.partial=p.stages.some(s=>s.progress===null&&s.state!=='planned')
    const weight=p.stages.reduce((n,s)=>n+s.weight,0)
    p.percent=p.stages.reduce((n,s)=>n+s.weight*(s.progress??0),0)/weight
  }
  return bindings
}

export async function mergeImports(graph,refs,settings,data,{stat=inspectFile}={}){
  const count={artifacts:0,plans:0}
  if(data?.schema!==1)return count
  const {view,workspaces}=graph
  const actors=new Map(view.people.filter(a=>!a.project).map(a=>[a.id,a]))
  const plans=installPlans(graph,settings.plans?list(data.plans).slice(0,256):[],actors,settings.mask)
  count.plans=plans.size
  if(!settings.files)return count

  const live=new Map(),files=new Map(),links=new Map(),seen=new Map(),byName=new Map()
  function remember(file,path,stage){
    const name=JSON.stringify([file.project,basename(path)])
    if(byName.has(name)&&byName.get(name)!==path)byName.set(name,null)
    else byName.set(name,path)
    links.set(file,{name,path,stage})
  }
  for(const f of view.files){
    const ref=refs.get(f.id)
    if(!ref)continue
    const path=join(ref.root,ref.relative)
    live.set(opaque('v',f.project,f.actor,path),f)
    remember(f,path)
  }
  for(const row of list(data.artifacts).slice(0,4096)){
    const actor=actorKey(row?.botId)
    if(!actors.has(actor)||!time(row.at)||!['working','ready','blocked','done'].includes(row.state))continue
    const p=workspaces.get(strip(row.workspace))
    if(!p&&row.workspace!==null)continue
    if(row.recordOnly!=null){
      if(row.state!=='done'||!text(row.recordOnly)||!sha.test(row.recordOnly))continue
      const project=p?.id??null
      const id=opaque('f','record',project,actor,row.recordOnly)
      files.set(id,{id,project,actor,name:'受保护的归档记录',kind:'file',at:row.at,
        progress:100,state:'done',unavailable:true,revision:''})
      if(p&&!p.members.includes(actor))p.members.push(actor)
      continue
    }
    const path=location(row.root,row.relative)
    if(!path||row.hash!=null&&!text(row.hash))continue
    const project=p?.id??null
    const series=opaque('v',project,actor,path)
    const hash=row.hash?.toLowerCase()||''
    const id=opaque('f',series,hash)
    if(seen.has(id)&&seen.get(id).row.at>=row.at)continue
    seen.set(id,{row,actor,p,project,series,path,id,hash})
  }

  const groups=new Map()
  for(const item of seen.values()){
    if(!groups.has(item.path))groups.set(item.path,[])
    groups.get(item.path).push(item)
  }
  const queue=[...groups]
  let cursor=0
  async function read(){
    while(cursor<queue.length){
      const [path,items]=queue[cursor++]
      const {root,relative}=items[0].row
      let info
      try{info=await stat(root,relative)}catch{info=null}
      const hashed=items.some(i=>sha.test(i.hash))
      const current=hashed&&info?(stat===inspectFile?await digest(path,info):info.hash):null
      for(const {row,actor,p,project,series,id,hash} of items.sort((a,b)=>b.row.at-a.row.at)){
        const available=!!info&&(!hash||sha.test(hash)&&current===hash)
        const existing=available?live.get(series):null
        const file=existing||{id,project,actor}
        const tasks=project&&Number.isSafeInteger(row.number)?view.tasks.filter(t=>
          t.project===project&&t.actor===actor&&t.num===row.number):[]
        if(tasks.length===1)file.task=tasks[0].id
        const ext=extname(path).slice(1).toLowerCase()
        const kind=hash.startsWith('folder:')?'folder':/^[a-z0-9]{1,8}$/.test(ext)?ext:'file'
        if(!files.has(file.id)){
          Object.assign(file,{name:settings.mask?'成果文件':label(basename(path),'成果文件'),series,kind,
            at:row.at,progress:percent(row.progress),state:row.state,unavailable:!available,
            revision:settings.mask?'':label(row.revision,'',24)})
          if(available){
            file.size=info.size
            live.set(series,file)
            refs.set(file.id,{root,relative,...(hash?{digest:hash}:{})})
          }
          if(p&&!p.members.includes(actor))p.members.push(actor)
          remember(file,path,row.stage)
          files.set(file.id,file)
        }
        if(available&&hash)refs.set(file.id,{root,relative,digest:hash})
      }
    }
  }
  await Promise.all(Array.from({length:4},read))
  count.artifacts=files.size
  const all=new Map(view.files.map(f=>[f.id,f]))
  for(const [id,f] of files)all.set(id,f)
  view.files=[...all.values()].sort(order)
  for(const f of view.files){
    const link=links.get(f)
    if(!link)continue
    for(const b of plans.get(f.project)||[]){
      const matches=link.stage!=null?link.stage===b.key:
        b.tasks.has(f.task)||byName.get(link.name)===link.path&&b.outputs.has(basename(link.path))
      if(matches)b.stage.files.push(f.id)
    }
  }
  return count
}
