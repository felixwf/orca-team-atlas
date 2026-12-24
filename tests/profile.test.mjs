import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,chmod,link,realpath,rm,symlink,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readProfile,readData} from '../lib/profile.mjs'
import {service,defaults} from '../worker.mjs'
const config={schema:1,enabled:true,botIds:['sample-id'],defaults:{activity:true,imports:true,files:true,realtime:true}}
const sample={schema:1,plans:[],artifacts:[]}
test('Local settings require a private owner directory, regular files, schema and explicit roster',async t=>{
  const dir=await mkdtemp(join(await realpath(tmpdir()),'atlas-test-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const path=join(dir,'profile.json'),data=join(dir,'data.json')
  const put=v=>writeFile(path,JSON.stringify(v),{mode:0o600})
  assert.equal(await readProfile(dir),null)
  await assert.rejects(readData(dir))
  await put(config)
  assert.deepEqual((await readProfile(dir)).botIds,config.botIds)
  await chmod(dir,0o755)
  await assert.rejects(readProfile(dir))
  await chmod(dir,0o700)
  await chmod(path,0o640)
  await assert.rejects(readProfile(dir))
  await chmod(path,0o600)
  for(const bad of [{schema:0},{botIds:undefined},{botIds:['x','x']},{defaults:{mask:1}},{botIds:['../bad']}]){
    await put({...config,...bad})
    await assert.rejects(readProfile(dir))
  }
  await put({...config,enabled:false})
  assert.equal(await readProfile(dir),null)
  await symlink(path,data)
  await assert.rejects(readData(dir))
  await rm(data)
  await writeFile(data,JSON.stringify(sample),{mode:0o600})
  assert.deepEqual(await readData(dir),sample)
  await link(data,join(dir,'also'))
  await assert.rejects(readData(dir))
})
function fixture(){
  const store=new Map(),calls=[]
  const orca={storage:{get:async k=>store.get(k),set:async(k,v)=>store.set(k,v),delete:async k=>store.delete(k)}}
  const deps={profile:async()=>config,importData:async()=>sample,query:async ([a,b])=>{
    calls.push(a+' '+b)
    return {worktrees:[],bots:[{id:'sample-id',name:'Demo One'},{id:'another',name:'Demo Two'}],messages:[],workers:[],items:[],chats:[]}
  }}
  return {store,calls,orca,deps,api:service(orca,deps)}
}
test('Scope follows local profile, settings override defaults, reset survives restart',async()=>{
  const {api,calls,orca,deps}=fixture()
  const view=await api.snapshot()
  assert.deepEqual(view.people.map(p=>p.name),['Demo One'])
  assert.equal(calls.filter(s=>s==='bot item').length,1)
  assert.deepEqual(view.profile,{enabled:true,artifacts:0,plans:0})
  assert.equal(view.settings.realtime,true)
  assert.equal((await api.configure({settings:{realtime:false}})).ok,true)
  assert.equal((await service(orca,deps).snapshot()).settings.realtime,false)
  assert.equal((await api.configure({reset:true})).ok,true)
  assert.deepEqual((await service(orca,deps).snapshot()).settings,defaults)
})
test('Invalid or missing bound profiles suspend collection and preserve preferences until recovery',async()=>{
  const {api,calls,orca,deps,store}=fixture()
  assert.equal((await api.configure({settings:{realtime:false}})).ok,true)
  const saved=structuredClone(store)
  const valid=deps.profile
  for(const failure of [async()=>{throw Error('private detail')},async()=>null]){
    deps.profile=failure
    for(const client of [api,service(orca,deps)]){
      const v=await client.snapshot()
      assert.deepEqual(v.flags,['profile'])
      assert.equal(v.settings.activity,false)
      assert.equal(v.settings.navigate,false)
      assert.deepEqual(v.people,[])
      assert.deepEqual(await client.configure({settings:{activity:true}}),{ok:false})
      assert.deepEqual(structuredClone(store),saved)
      assert.deepEqual(calls,[])
    }
  }
  deps.profile=valid
  const recovered=await api.snapshot()
  assert.equal(recovered.settings.realtime,false)
  assert.equal(recovered.people.length,1)
})
test('Without an existing profile optional sources remain off',async()=>{
  const {api,calls,deps}=fixture()
  deps.profile=async()=>null
  const view=await api.snapshot()
  assert.deepEqual(view.settings,defaults)
  assert.deepEqual(calls,['worktree ps','bot list'])
  assert.equal(view.profile,undefined)
})
