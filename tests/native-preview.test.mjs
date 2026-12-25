import test from 'node:test'
import assert from 'node:assert/strict'
import {copyFile,mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {service} from '../worker.mjs'
import {openArtifact} from '../lib/files.mjs'
import {opaque} from '../lib/graph.mjs'

const native={ok:true,opened:'orca'},system={ok:true,opened:'quicklook'}
const png='Drafts/蓝图 一.PNG'
async function sample(t){
  const area=await mkdtemp(join(await realpath(tmpdir()),'atlas-native-'))
  t.after(()=>rm(area,{recursive:true,force:true}))
  const root=join(area,'Project')
  await mkdir(join(root,'Drafts'),{recursive:true})
  await copyFile(new URL('../assets/preview.png',import.meta.url),join(root,png))
  const target={path:root,workspace:'one',aliases:['one','id:one']}
  const list={workspaces:['one','two'].map(id=>({id:'worktree:'+id,hostId:'local',path:root}))}
  const context={workspaceId:'worktree:one'}
  const calls=[]
  const host={
    has:()=>true,
    async call(method,params){
      if(method==='workspace.list')return list
      if(method==='workspace.readContext')return context
      calls.push([method,params])
      return {opened:true}
    }
  }
  const quick=async path=>{calls.push(['quick',path]);return true}
  const options={host,target,navigate:true,valid:async()=>true,quick}
  const ref={root,relative:png}
  const open=(relative,overrides)=>openArtifact({root,relative},{...options,...overrides})
  return {root,area,target,list,context,calls,host,quick,options,ref,open}
}

test('A click uses only the known file, project and host ID, even with identical project paths',async t=>{
  const f=await sample(t)
  const storage={get:async()=>({settings:{plans:true,files:true}}),set:async()=>{}}
  const workspaces=f.list.workspaces.map(w=>({...w,worktreeId:w.id}))
  const deps={collect:async()=>({workspaces,bots:[],items:[],messages:[],chats:[],workers:[]}),
    plan:async()=>({version:1,workspaces:{[opaque('p','one')]:{stages:[{name:'Draft',weight:1,files:[png]}]}}}),
    quick:f.quick}
  const api=service({host:f.host,storage,grantedCapabilities:['workspace:write']},deps)
  const view=await api.snapshot()
  assert.equal(view.files.length,1)
  const input={page:1,id:view.files[0].id,open:true,workspaceId:'worktree:two',path:'x.png',root:f.area,relative:'x.png'}
  assert.deepEqual(await api.preview(input),native)
  assert.deepEqual(f.calls.splice(0),[['editor.open',{workspaceId:'worktree:one',path:png}]])
  for(const wrong of [{page:2},{id:'x.png'},{id:view.projects[0].ref}]){
    assert.equal((await api.preview({...input,...wrong})).ok,false)
  }
  assert.equal((await api.preview({...input,open:false})).ok,false)
  assert.deepEqual(f.calls,[])
  const readOnly=service({host:f.host,storage,grantedCapabilities:[]},deps)
  await readOnly.snapshot()
  assert.deepEqual(await readOnly.preview(input),system)
  assert.deepEqual(f.calls.splice(0),[['quick',join(f.root,png)]])
  await api.configure({settings:{mask:true}})
  await api.snapshot()
  assert.equal((await api.preview(input)).ok,false)
  await api.configure({settings:{mask:false,files:false}})
  await api.snapshot()
  assert.equal((await api.preview(input)).ok,false)
  assert.deepEqual(f.calls,[])
})

test('Rebase imports inside the owning workspace only. Respect disabled project switching',async t=>{
  const {ref,options,calls,context,open,area,root}=await sample(t)
  const nested={root:join(root,'Drafts'),relative:png.split('/')[1]}
  assert.deepEqual(await openArtifact(nested,options),native)
  assert.equal(calls.pop()[1].path,png)
  context.workspaceId='worktree:two'
  assert.deepEqual(await open(png,{navigate:false}),system)
  assert.deepEqual(calls.splice(0),[['quick',join(root,png)]])
  assert.deepEqual(await open(png),native)
  assert.deepEqual(calls.splice(0),[['workspace.open',{workspaceId:'worktree:one'}],
    ['editor.open',{workspaceId:'worktree:one',path:png}]])
  const other=join(area,'Project-copy')
  await mkdir(join(other,'Drafts'),{recursive:true})
  await copyFile(join(root,png),join(other,png))
  assert.deepEqual(await openArtifact({...ref,root:other},options),system)
  assert.deepEqual(calls,[['quick',join(other,png)]])
})

test('Never send a path to another project or a stale, remote, missing or ambiguous workspace',async t=>{
  const {list,root,calls,open}=await sample(t)
  const [w]=list.workspaces
  for(const rows of [[],[w,w],[{...w,id:'worktree:two'}],[{...w,hostId:'remote'}],
    [{...w,botHome:true}],[{...w,isArchived:true}],[{...w,path:root+'-copy'}],[w]]){
    list.workspaces=rows
    list.truncated=rows.length===1&&rows[0]===w
    assert.deepEqual(await open(png),system)
    assert.deepEqual(calls.splice(0),[['quick',join(root,png)]])
  }
})

test('Native media and source files open once. Office, offline and rejected editor requests use local viewers',async t=>{
  const {calls,root,host,open}=await sample(t)
  for(const ext of ['jpg','jpeg','webp','svg','pdf','mp4','md','csv','txt','cpp','ts','py']){
    await writeFile(join(root,'sample.'+ext),'example')
    assert.deepEqual(await open('sample.'+ext),native)
    assert.deepEqual(calls.splice(0),[['editor.open',{workspaceId:'worktree:one',path:'sample.'+ext}]])
  }
  for(const ext of ['pptx','xlsx','xls','heic','tiff']){
    await writeFile(join(root,'sample.'+ext),'example')
    assert.deepEqual(await open('sample.'+ext),system)
    assert.deepEqual(calls.splice(0),[['quick',join(root,'sample.'+ext)]])
  }
  assert.deepEqual(await open(png,{quickOnly:true}),system)
  assert.deepEqual(calls.splice(0),[['quick',join(root,png)]])
  assert.equal((await open(png,{quickOnly:true,quick:async()=>false})).ok,false)
  const call=host.call
  host.call=async(method,params)=>{
    if(method==='editor.open')throw new Error('host error '+root)
    return call(method,params)
  }
  assert.deepEqual(await open(png),system)
  assert.deepEqual(await open('sample.md'),{ok:true,page:1,pages:1,kind:'md',text:'example'})
  await writeFile(join(root,'demo.html'),'<script>skip()</script>')
  assert.equal((await open('demo.html')).text,'<script>skip()</script>')
  assert.deepEqual(calls,[['quick',join(root,png)]])
})

test('Privacy changes, swapped files, symlinks and disallowed types do not open a viewer',async t=>{
  const {root,calls,host,open}=await sample(t)
  await symlink(join(root,png),join(root,'shortcut.png'))
  for(const name of ['.hidden.png','secret.png','test.zip','app.dmg','run.exe'])await writeFile(join(root,name),'example')
  for(const name of ['.hidden.png','secret.png','shortcut.png','missing.png','../other.png','test.zip','app.dmg','run.exe']){
    assert.equal((await open(name)).ok,false)
    assert.equal((await open(name,{quickOnly:true})).ok,false)
  }
  assert.equal((await open(png,{valid:async()=>false})).ok,false)
  const call=host.call
  host.call=async(method,params)=>{
    if(method==='workspace.list')await writeFile(join(root,png),'changed')
    return call(method,params)
  }
  assert.equal((await open(png)).ok,false)
  assert.deepEqual(calls,[])
})
