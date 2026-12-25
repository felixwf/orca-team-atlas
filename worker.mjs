import {collect,openTarget,workspaceIndex,followProject} from './lib/local.mjs'
import {build} from './lib/graph.mjs'
import {turnLinks} from './lib/turn-links.mjs'
import {outputs,updateArchive} from './lib/outputs.mjs'
import {openArtifact,previewFile,revealFile,supportsQuickLook} from './lib/files.mjs'
import {measure} from './meters/index.mjs'
import {readFileSync} from 'node:fs'
import {readProfile,readData} from './lib/profile.mjs'
import {mergeImports,currentImport} from './lib/imports.mjs'

const {version}=JSON.parse(readFileSync(new URL('./orca-plugin.json',import.meta.url),'utf8'))
export const defaults={activity:false,turns:false,usage:false,plans:false,files:false,archive:false,mask:false,navigate:true,imports:false,realtime:false}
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
export function service(orca,deps={profile:readProfile,importData:readData}){
  let current=null,preferencesSaved,history,profile,profileError=false,bound=false
  const capable=orca.grantedCapabilities?.includes('workspace:write')===true
  const load=async()=>{
    // Recheck the fixed profile on refresh. Losing a roster must never turn
    // a scoped installation into an unrestricted one.
    profileError=false
    try{profile=await deps.profile?.()}catch{profile=null;profileError=true}
    if(profile)bound=true
    if(bound&&!profile)profileError=true
    if(profileError)current=null
    if(preferencesSaved)return
    let data
    let readable=true
    try{data=await orca.storage.get(key)}catch{readable=false}
    if(data?.profileBound===true){bound=true;if(!profile)profileError=true}
    if(profileError)return
    const pins=Object.create(null)
    for(const [i,p] of Object.entries(data?.pins||{}).slice(-1000))if(/^t[a-f0-9]{24}$/.test(i)&&/^p[a-f0-9]{24}$/.test(p))pins[i]=p
    const settings=preferences(data?.settings??(readable?profile?.defaults:null))
    if(!profile)settings.imports=false
    preferencesSaved={settings,pins}
  }
  const state=async()=>{
    await load()
    const {settings,pins}=profileError?{settings:{...defaults,navigate:false,mask:true},pins:{}}:preferencesSaved
    const raw=profileError?{workspaces:[],bots:[],items:[],chats:[],messages:[],workers:[]}:
      await (deps.collect||collect)(orca.host,settings,deps.query,profile?.botIds)
    const groups=settings.turns?await (deps.turnLinks||turnLinks)(raw.messages):[]
    const graph=build(raw,{groups,pins})
    const view=graph.view
    view.version=version
    if(raw.gaps?.length)view.gaps=raw.gaps
    if(profileError)view.flags.push('profile')
    view.settings=settings
    view.canNavigate=capable
    if(settings.usage){
      const usage=await (deps.measure||measure)(graph.meter)
      const events=new Map(usage.events.map(r=>[r.id,r]))
      for(const e of view.events)if(events.has(e.id))e.usage=events.get(e.id)
      view.usage={totals:usage.totals,available:usage.available,missing:usage.missing,mixed:usage.mixed}
    }
    const refs=await outputs(graph,settings,deps)
    if(profile){
      view.profile={enabled:settings.imports,artifacts:0,plans:0}
      if(settings.imports&&(settings.plans||settings.files)){
        try{
          const data=await deps.importData()
          const counts=await mergeImports(graph,refs,settings,data,deps)
          Object.assign(view.profile,counts)
        }catch{view.flags.push('profile')}
      }
    }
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
    else for(const f of view.files)if(!f.unavailable&&supportsQuickLook(f.kind))f.quickLook=true
    current={view,refs,routes:graph.routes,index:workspaceIndex(raw,graph.workspaces)}
    return view
  }
  async function save(input){
    await load()
    if(profileError&&input?.reset!==true)return {ok:false}
    const {settings,pins}=preferencesSaved||{settings:defaults,pins:{}}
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
      if(!profile)next.settings.imports=false
      if(profile)next.profileBound=true
      if(input.reset===true&&!profile){await orca.storage.delete(key);bound=false}
      else await orca.storage.set(key,next)
      preferencesSaved=next
      if(current&&!input.reset&&!input.task&&input.settings&&Object.keys(input.settings).length===1&&
         typeof input.settings.realtime==='boolean')current.view.settings=next.settings
      else current=null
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
    const snapshot=current
    if(!snapshot?.view.settings.files||snapshot.view.settings.mask)return {ok:false}
    const ref=snapshot.refs.get(input?.id)
    if(!ref)return {ok:false}
    const valid=async()=>await currentImport(ref)&&current===snapshot
    if(!await valid())return {ok:false,reason:'文件或项目已更改，请刷新后重试。'}
    if(reveal)return (deps.reveal||revealFile)(ref.root,ref.relative)
    if(input.open===true){
      if(input.page!==1)return {ok:false}
      const file=snapshot.view.files.find(f=>f.id===input.id)
      if(!file||file.unavailable)return {ok:false}
      const project=snapshot.view.projects.find(p=>p.id===file.project)
      const target=capable&&project?snapshot.routes.get(project.ref):null
      return openArtifact(ref,{host:orca.host,target,navigate:snapshot.view.settings.navigate,valid,
        quickOnly:input.quickLook===true,quick:deps.quick})
    }
    return deps.preview?deps.preview(ref.root,ref.relative,input.page):previewFile(ref.root,ref.relative,input.page,true)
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
    try{
      // The desktop panel transport accepts JSON only. In particular, some
      // stages and file records legitimately lack a linked task.
      return JSON.parse(JSON.stringify(await fn(input)))
    }catch{return {ok:false}}
  })
}
