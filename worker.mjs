import {collect,openTarget,workspaceIndex,followProject} from './lib/local.mjs'
import {build} from './lib/graph.mjs'
import {turnLinks} from './lib/turn-links.mjs'
import {outputs,updateArchive} from './lib/outputs.mjs'
import {previewFile,revealFile} from './lib/files.mjs'
import {measure} from './meters/index.mjs'

export const defaults={activity:false,turns:false,usage:false,plans:false,files:false,archive:false,mask:false,navigate:true}
const key='team.atlas.settings.v1',archiveKey='team.atlas.closed.v1'
function preferences(data){
  const settings={...defaults}
  for(const k of Object.keys(settings))if(typeof data?.[k]==='boolean')settings[k]=data[k]
  if(!settings.activity)settings.turns=settings.usage=settings.archive=false
  return settings
}
function privateLabels(view){
  view.projects.forEach((p,i)=>{
    p.name='项目 '+(i+1)
    p.stages.forEach((s,j)=>{s.name='阶段 '+(j+1);s.owner=''})
  })
  view.people.forEach((b,i)=>{b.name=b.project?'项目 AI '+(view.projects.findIndex(p=>p.id===b.project)+1):'Bot '+(i+1)})
  view.tasks.forEach((t,i)=>{t.num=null;t.name='事项 '+(i+1)})
  view.files.forEach((f,i)=>{f.name='文件 '+(i+1);f.revision=''})
}
export function service(orca,deps={}){
  let current=null,preferencesSaved,history
  const capable=orca.grantedCapabilities?.includes('workspace:write')===true
  const load=async()=>{
    if(preferencesSaved)return
    let data
    try{data=await orca.storage.get(key)}catch{}
    const pins=Object.create(null)
    for(const [i,p] of Object.entries(data?.pins||{}).slice(-1000))if(/^t[a-f0-9]{24}$/.test(i)&&/^p[a-f0-9]{24}$/.test(p))pins[i]=p
    preferencesSaved={settings:preferences(data?.settings),pins}
  }
  const state=async()=>{
    await load()
    const {settings,pins}=preferencesSaved
    const raw=await (deps.collect||collect)(orca.host,settings)
    const groups=settings.turns?await (deps.turnLinks||turnLinks)(raw.messages):[]
    const graph=build(raw,{groups,pins})
    const view=graph.view
    view.settings=settings
    view.canNavigate=capable
    if(settings.usage){
      const usage=await (deps.measure||measure)(graph.meter)
      const events=new Map(usage.events.map(r=>[r.id,r]))
      for(const e of view.events)if(events.has(e.id))e.usage=events.get(e.id)
      view.usage={totals:usage.totals,available:usage.available,missing:usage.missing,mixed:usage.mixed}
    }
    const refs=await outputs(graph,settings,deps)
    if(settings.archive){
      try{
        if(history===undefined)history=await orca.storage.get(archiveKey)||[]
        const next=updateArchive(view,history)
        if(!view.flags.length&&JSON.stringify(history)!==JSON.stringify(next)){
          await orca.storage.set(archiveKey,next)
          history=next
        }
      }catch{view.flags.push('storage')}
    }
    if(settings.mask)privateLabels(view)
    current={view,refs,routes:graph.routes,index:workspaceIndex(raw,graph.workspaces)}
    return view
  }
  async function save(input){
    await load()
    const {settings,pins}=preferencesSaved
    let next
    if(input?.reset===true)next={settings:{...defaults},pins:{}}
    else if(input?.task){
      const t=current?.view.tasks.find(t=>t.id===input.task)
      if(!t||!settings.activity||input.project!==null&&!current.view.projects.some(p=>p.id===input.project))return {ok:false}
      const changed={...pins}
      if(input.project)changed[t.id]=input.project
      else delete changed[t.id]
      next={pins:changed,settings}
    }else if(input?.settings&&typeof input.settings==='object')next={settings:preferences({...settings,...input.settings}),pins}
    else return {ok:false}
    try{
      if(input.reset===true||!next.settings.archive&&settings.archive){await orca.storage.delete(archiveKey);history=undefined}
      if(input.reset===true)await orca.storage.delete(key)
      else await orca.storage.set(key,next)
      preferencesSaved=next
      current=null
      return {ok:true}
    }catch{return {ok:false}}
  }
  let queue=Promise.resolve()
  const serial=fn=>arg=>{
    const r=queue.then(()=>fn(arg)).catch(()=>({ok:false}))
    queue=r
    return r
  }
  const file=async(input,reveal=false)=>{
    if(!current?.view.settings.files||current.view.settings.mask)return {ok:false}
    const ref=current.refs.get(input?.id)
    if(!ref)return {ok:false}
    return reveal?(deps.reveal||revealFile)(ref.root,ref.relative):(deps.preview||previewFile)(ref.root,ref.relative,input?.page)
  }
  return {
    snapshot:serial(async()=>{try{return await state()}catch{current=null;return {ok:false}}}),configure:serial(save),
    follow:async()=>{
      try{
        const snapshot=current
        const result=await followProject(orca.host,snapshot?.index,deps.query)
        return current===snapshot?result:{project:null}
      }catch{return {project:null}}
    },
    navigate:async input=>{
      if(!capable||!current?.view.settings.navigate||current.view.settings.mask)return {ok:false}
      const ref=current.routes.get(input?.ref)
      return ref?(deps.open||openTarget)(orca.host,ref):{ok:false}
    },
    preview:input=>file(input),reveal:input=>file(input,true)
  }
}
export default function activate(orca){
  for(const [name,fn] of Object.entries(service(orca)))orca.panels.handle(name,async input=>{
    try{return await fn(input)}catch{return {ok:false}}
  })
}
