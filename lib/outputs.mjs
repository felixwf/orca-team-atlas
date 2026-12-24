import {constants} from 'node:fs'
import {open,realpath} from 'node:fs/promises'
import {basename,join,relative,isAbsolute,resolve} from 'node:path'
import {homedir} from 'node:os'
import {label,opaque,time} from './graph.mjs'
import {inspectFile} from './files.mjs'

const percent=n=>Number.isFinite(n)&&n>=0&&n<=100?n:null
// Optional, bounded metadata contract. Never execute a file from the workspace.
async function readPlan(root){
  if(!isAbsolute(root)||root!==resolve(root)||root==='/'||root===homedir()||homedir().startsWith(root+'/')||
     /\/\.|^\/(?:Library|System|etc|var|dev|bin|proc|usr|private\/etc)(?:\/|$)/i.test(root))return
  const path=join(root,'team-atlas.json')
  let fd
  try{
    if(await realpath(path)!==path)return
    fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    const info=await fd.stat()
    if(!info.isFile()||info.nlink!==1||info.size>131072)return
    const buf=Buffer.alloc(info.size+1)
    const {bytesRead}=await fd.read(buf)
    if(bytesRead!==info.size)return
    return JSON.parse(buf.subarray(0,bytesRead).toString('utf8'))
  }catch{return}finally{await fd?.close()}
}
export async function outputs(graph,settings,{plan=readPlan,stat=inspectFile}={}){
  const {view,roots,items}=graph
  const refs=new Map(),files=new Map()
  const workspaces=new Map()
  const uniqueBot=new Map()
  for(const w of view.people)if(!w.project)uniqueBot.set(w.name,uniqueBot.has(w.name)?null:w.id)
  for(const root of roots.values())workspaces.set(root,(workspaces.get(root)||0)+1)
  const queue=[],metadata=new Map()
  function register(p,path,actor,task,stage,revision,progress){
    const root=roots.get(p.id)
    if(!root||!settings.files||typeof path!=='string'||!path||path.length>1024||queue.length>=500)return
    if(isAbsolute(path))path=relative(root,path)
    if(!path||path.split('/').some(s=>s.startsWith('.')||!s))return
    const id=opaque('f',p.id,actor,path)
    if(stage&&!stage.files.includes(id))stage.files.push(id)
    const old=metadata.get(id)
    if(old){
      old.revision=revision||old.revision
      old.progress=progress??old.progress
      if(task)old.tasks.add(task)
      return
    }
    const item={tasks:new Set(task?[task]:[]),revision,progress}
    metadata.set(id,item)
    queue.push(async()=>{
      const data=await stat(root,path)
      if(!data)return
      const entry={id,actor,project:p.id,name:label(basename(path),'成果文件'),kind:data.kind,at:data.modified,size:data.size,
        task:item.tasks.size===1?[...item.tasks][0]:null,revision:item.revision,progress:item.progress}
      files.set(id,entry);refs.set(id,{root,relative:path})
    })
  }
  for(const p of view.projects){
    const root=roots.get(p.id)
    const tasks=view.tasks.filter(t=>t.project===p.id&&t.status!=='canceled')
    for(const t of tasks){
      const i=items.get(t.id)
      for(const link of i?.links||[])if(link?.kind==='file'&&typeof link.ref==='string'&&(t.auto===p.id||isAbsolute(link.ref)))register(p,link.ref,t.actor,t.id)
    }
    if(root&&settings.plans){
      const input=await plan(root)
      // A shared directory is not a project key. Each workspace selects its own plan.
      const spec=input?.workspaces?.[p.id]??(workspaces.get(root)===1?input:null)
      if(input&&(!spec||input.version!==1||!Array.isArray(spec?.stages)||spec.stages.length>80))p.planError=true
      else if(input){
        const stages=spec.stages
        const bad=stages.some(s=>!s||!label(s.name)||!(s.weight>0&&s.weight<=1e6&&Number.isFinite(s.weight))||
          (s.progress!=null&&percent(s.progress)===null)||s.files!=null&&!Array.isArray(s.files))
        if(bad)p.planError=true
        else for(const r of stages){
          const actor=uniqueBot.get(r.owner)||null
          const t=tasks.find(t=>t.num!=null&&t.num===r.item&&t.actor===actor)
          const progress=percent(r.progress)
          const stage={name:label(r.name),weight:r.weight,progress,actor,owner:label(r.owner),files:[],task:t?.id??null,
            state:progress===100?'done':r.state==='waiting'?'waiting':r.state==='active'||progress>0?'active':'planned'}
          if(actor&&!p.members.includes(actor))p.members.push(actor)
          for(const file of r.files||[]){
            const path=typeof file==='string'?file:file?.path
            if(typeof path!=='string'||isAbsolute(path))continue
            register(p,path,actor,t?.id,stage,label(file?.version,'',24),percent(file?.progress))
          }
          p.stages.push(stage)
        }
      }
    }
    if(p.stages.length){
      p.mode='plan'
      p.partial=p.stages.some(s=>s.progress===null&&s.state!=='planned')
      const sum=p.stages.reduce((n,s)=>n+s.weight,0)
      p.percent=p.stages.reduce((n,s)=>n+s.weight*(s.progress||0),0)/sum
    }else{
      p.mode='items'
      p.percent=tasks.length?100*tasks.filter(t=>t.status==='done').length/tasks.length:null
      p.stages=tasks.slice().reverse().map(t=>({name:t.name,actor:t.actor,task:t.id,files:[],state:t.status,progress:t.status==='done'?100:null}))
    }
  }
  let cursor=0
  await Promise.all(Array.from({length:6},async()=>{while(cursor<queue.length)await queue[cursor++]()}))
  view.files=[...files.values()].sort((a,b)=>b.at-a.at||a.id.localeCompare(b.id))
  for(const p of view.projects)for(const s of p.stages){
    s.files=s.files.filter(id=>refs.has(id))
    for(const f of view.files)if(s.task&&s.task===f.task&&!s.files.includes(f.id))s.files.push(f.id)
  }
  return refs
}
// Local opt-in archive of completed task IDs only. Never keep a conversation,
// a document name, path, project name, task title or cost in persistent storage.
export function updateArchive(view,old,now=Date.now()){
  const usable=new Map(view.tasks.map(t=>[t.id,t]))
  const activeP=new Set(view.projects.map(p=>p.id)),activeB=new Set(view.people.map(b=>b.id))
  const keep=new Map()
  for(const row of Array.isArray(old)?old:[]){
    if(!/^t[a-f0-9]{24}$/.test(row?.id)||!activeP.has(row.project)||!activeB.has(row.actor)||
       !time(row.at)||row.at>now||now-row.at>90*86400000||usable.has(row.id))continue
    keep.set(row.id,{id:row.id,project:row.project,actor:row.actor,at:row.at})
  }
  view.history=[...keep.values()]
  for(const {id,project,actor,at,status} of view.tasks)if(status==='done'&&project&&time(at)&&at<=now&&now-at<=90*86400000)
    keep.set(id,{id,project,actor,at})
  return [...keep.values()].sort((a,b)=>b.at-a.at).slice(0,500)
}
