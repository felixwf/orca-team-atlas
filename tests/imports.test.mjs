import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {homedir,tmpdir} from 'node:os'
import {mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {build,opaque} from '../lib/graph.mjs'
import {mergeImports,currentImport} from '../lib/imports.mjs'

const root=join(homedir(),'Atlas-fixture')
const sha=s=>createHash('sha256').update(s).digest('hex')
const bots=[{id:'ink-agent',name:'Wren'},{id:'clay-agent',name:'Dove'}]
const actor=opaque('b',bots[0].id)
const both={files:true,plans:true}
const artifact={botId:bots[0].id,workspace:'worktree:garden',root,relative:'book/Leaf.md',
  hash:sha('leaf'),state:'done',progress:100,revision:'Edition 2',at:24}
const base={id:'sketch',name:'Review',owners:bots.map(b=>b.id),weight:3,progress:100,
  state:'done',outputs:['Leaf.md'],items:[6]}
const plan={workspace:'garden',stages:[base,{id:'polish',name:'Adjust',owners:[bots[1].id],
  weight:1,progress:40,state:'active'}]}
const info=async()=>({size:4,kind:'md',modified:23,hash:sha('leaf')})
function fixture(){
  const g=build({bots,workspaces:['garden','pond'].map(worktreeId=>({
    worktreeId,hostId:'local',displayName:'Workshop',path:root,agents:[]
  }))})
  g.view.tasks=[{id:'task-a',actor,project:g.view.projects[0].id,num:6},
    {id:'task-b',actor,project:g.view.projects[1].id,num:6}]
  return g
}

test('Local import joins exact workspaces, deduplicates current files, and keeps older versions inert',async()=>{
  const graph=fixture(),refs=new Map()
  const [a,b]=graph.view.projects
  const initial={id:'found',project:a.id,actor,name:'Leaf.md',kind:'md',at:18}
  graph.view.files.push(initial)
  refs.set(initial.id,{root:join(root,'book'),relative:'Leaf.md'})
  const data={schema:1,plans:[plan],artifacts:[
    {...artifact,number:6},{...artifact,at:10},
    {...artifact,hash:sha('old'),at:12,revision:'Edition 1'},
    {...artifact,workspace:'pond',at:19,progress:40,state:'working',number:6},
    {...artifact,workspace:null,at:8},
    {...artifact,workspace:'absent'},
    {...artifact,workspace:undefined},
    {...artifact,botId:'unregistered'}
  ]}
  let reads=0
  assert.deepEqual(await mergeImports(graph,refs,both,data,{stat:async()=>{reads++;return info()}}),
    {artifacts:4,plans:1})
  assert.equal(reads,1)
  const [latest,other,old,onlyGlobal]=graph.view.files
  assert.equal(graph.view.files.length,4)
  assert.equal(latest.id,initial.id)
  assert.equal(latest.at,24)
  assert.equal(latest.task,'task-a')
  assert.equal(other.task,'task-b')
  assert.equal(other.project,b.id)
  assert.equal(other.state,'working')
  assert.equal(other.progress,40)
  assert.equal(latest.series,old.series)
  assert.notEqual(other.series,latest.series)
  assert.equal(old.unavailable,true)
  assert.equal(refs.has(old.id),false)
  assert.equal(onlyGlobal.project,null)
  assert.equal(refs.get('found').digest,artifact.hash)
  assert.equal(a.percent,85)
  assert.equal(a.stages[0].task,'task-a')
  assert.deepEqual(a.stages[0].files,[latest.id,old.id])
  assert.equal(a.stages[0].owners.length,2)
  assert.equal(a.stages[0].actor,actor)
  assert.equal(a.stages[1].state,'active')
  assert.equal(a.stages[1].task,null)
  assert.deepEqual(JSON.parse(JSON.stringify(a.stages)),a.stages)
  assert.equal(b.stages.length,0)
  assert.equal(b.members.filter(id=>id===actor).length,1)
  const json=JSON.stringify(graph.view)
  for(const value of [root,artifact.hash,'ink-agent','worktree:garden','book/Leaf.md'])assert.equal(json.includes(value),false)
})

test('Masked, disabled and unrelated records never turn into visible names or file actions',async()=>{
  const data={schema:1,artifacts:[artifact],plans:[plan]}
  for(const settings of [{files:false,plans:false},{files:false,plans:true}]){
    const g=fixture(),refs=new Map()
    let calls=0
    await mergeImports(g,refs,settings,data,{stat:()=>calls++})
    assert.equal(calls,0)
    assert.equal(g.view.files.length,0)
    assert.equal(g.view.projects[0].stages.length,settings.plans?2:0)
  }
  const g=fixture(),refs=new Map()
  await mergeImports(g,refs,{...both,mask:true},data,{stat:info})
  assert.doesNotMatch(JSON.stringify(g.view),/Leaf\.md|Edition 2|Review|Adjust/)
  const fresh=fixture()
  assert.deepEqual(await mergeImports(fresh,new Map(),both,{...data,schema:2}),{plans:0,artifacts:0})
  assert.equal(fresh.view.files.length,0)
})

test('Unsafe references are excluded before probing, missing files and folders retain only the record',async()=>{
  const graph=fixture(),refs=new Map()
  const invalid=['../Leaf.md','book/./Leaf.md','.env','password.txt','id_rsa.txt',
    'Library/Leaf.md','a//b.md',join(root,'Leaf.md'),'folder\\outside.txt','secrets.csv','./a.md']
  const artifacts=[...invalid.map(relative=>({...artifact,relative})),
    ...['/',homedir(),join(homedir(),'.hidden'),join(homedir(),'Library'),root+'/../x'].map(root=>({...artifact,root})),
    {...artifact,relative:'unset.md'}, {...artifact,relative:'Example',hash:'folder:1:2:3'}]
  const attempts=[]
  await mergeImports(graph,refs,both,{schema:1,artifacts},{stat:async(r,file)=>{attempts.push(file);return null}})
  assert.deepEqual(attempts.sort(),['Example','unset.md'])
  assert.equal(refs.size,0)
  assert.equal(graph.view.files.length,2)
  assert.equal(graph.view.files.filter(f=>f.kind==='folder').length,1)
  assert.ok(graph.view.files.every(f=>f.unavailable))
  assert.equal(await currentImport(null),false)
  assert.equal(await currentImport({root,relative:'demo.pdf'}),true)
  assert.equal(await currentImport({root,relative:'../outside.pdf',digest:artifact.hash}),false)
})

test('Duplicate names require an explicit link, ambiguous or malformed plans preserve fallback state',async()=>{
  const graph=fixture(),refs=new Map()
  const a=graph.view.projects[0]
  const artifacts=[artifact,{...artifact,relative:'other/Leaf.md',stage:'polish'}]
  const stages=[base,{...plan.stages[1],state:'blocked',progress:null}]
  await mergeImports(graph,refs,both,{schema:1,plans:[{...plan,stages}],artifacts},{stat:info})
  assert.equal(a.partial,true)
  assert.equal(a.percent,75)
  assert.deepEqual(a.stages[0].files,[])
  assert.equal(a.stages[1].files.length,1)
  assert.equal(a.stages[1].state,'waiting')
  for(const plans of [[plan,plan],[{...plan,workspace:'gone'}],[{...plan,stages:[base,base]}],
    [{...plan,stages:[{...base,weight:-3}]}],[{...plan,stages:[{...base,progress:40}]}]]){
    const g=fixture()
    assert.deepEqual(await mergeImports(g,new Map(),both,{schema:1,plans}),{artifacts:0,plans:0})
    assert.deepEqual(g.view.projects[0].stages,[])
  }
})

test('A protected record carries no filename, disk action or external reference',async()=>{
  const graph=fixture(),refs=new Map()
  const row={...artifact,recordOnly:sha('protected')}
  let reads=0
  await mergeImports(graph,refs,both,{schema:1,artifacts:[row,{...row,state:'working'}]},
    {stat:async()=>{reads++;return null}})
  assert.equal(reads,0)
  assert.equal(graph.view.files.length,1)
  assert.equal(graph.view.files[0].unavailable,true)
  assert.equal(refs.size,0)
  assert(!JSON.stringify(graph.view).includes('Leaf.md'))
  assert(!JSON.stringify(graph.view).includes(row.recordOnly))
})

test('Digest references stop working when the file is replaced',async t=>{
  const dir=await mkdtemp(join(await realpath(tmpdir()),'atlas-import-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const ref={root:dir,relative:'Example.md',digest:sha('leaf')}
  const location=join(dir,ref.relative)
  await writeFile(location,'leaf')
  // Keep the host home and project filesystem untouched.
  const base=await realpath(tmpdir())
  const old=process.env.HOME
  try{
    process.env.HOME=base
    assert.equal(await currentImport(ref),true)
    await writeFile(location,'fern')
    assert.equal(await currentImport(ref),false)
  }finally{if(old===undefined)delete process.env.HOME;else process.env.HOME=old}
})
