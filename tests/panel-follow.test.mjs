import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const script=readFileSync(new URL('../panel/app.js',import.meta.url),'utf8')
const settle=()=>new Promise(resolve=>setImmediate(resolve))
function sample(active,...ids){
  return {active,projects:ids.map(id=>({id,name:id,stages:[],members:[]})),events:[],people:[],tasks:[],flags:[],settings:{mask:true}}
}
function panel(initial,follow){
  const events={},timers={},intervals={},calls=[]
  let view=initial,reply=follow,preview=false
  function element(tagName){
    return {tagName,children:[],hidden:true,style:{},classList:{toggle(){}},
      add(x){this.children.push(x)},append(x){this.children.push(x)},replaceChildren(){this.children=[]},
      querySelector(){return null},setAttribute(){},removeAttribute(){},addEventListener(type,f){this[type]=f}}
  }
  const nodes={app:element(),pop:element(),toast:element()}
  const document={getElementById:id=>nodes[id],createElement:element,createElementNS:()=>element(),addEventListener(){}}
  const orca={on:(event,fn)=>events[event]=fn,plugin:{request:async op=>{
    calls.push(op)
    if(op==='snapshot')return view
    if(op==='follow')return reply
    throw Error('unexpected operation')
  }}}
  const window={orca,addEventListener(){},scrollTo(){},atlasReader:{isOpen:()=>preview},makeAtlasDemo:()=>sample('demo','demo')}
  runInNewContext(script,{document,window,scrollY:0,Option:class{constructor(name,id){this.value=id}},
    setTimeout:(fn,ms)=>{timers[ms]=fn;return ms},clearTimeout:ms=>delete timers[ms],setInterval:(f,n)=>intervals[n]=f})
  const picker=()=>nodes.app.children[1].children[0]
  return {calls,nodes,document,picker,change(v,r){view=v;reply=r},setPreview:v=>preview=v,
    choose(id){const x=picker();x.value=id;x.onchange()},
    fire(event='workspace.changed'){events[event]();timers[180]?.();return settle()},
    tick(){intervals[1200]();return settle()}}
}

test('new workspace refreshes once and follows, removal replaces stale selection, no navigation',async()=>{
  const p=panel(sample('a','a'),{project:'a'})
  await settle()
  p.change(sample('b','a','b'),{project:null,refresh:true})
  await p.fire()
  assert.equal(p.picker().value,'b')
  assert.equal(p.calls.filter(x=>x==='snapshot').length,2)
  p.change(sample('a','a'),{project:'a'})
  await p.fire('workspace.removed')
  assert.equal(p.picker().value,'a')
  assert.equal(p.picker().children.length,2)
  assert.ok(p.calls.every(x=>['snapshot','follow'].includes(x)))
})
test('manual all survives changes and reader or detail delays refresh',async()=>{
  const p=panel(sample('a','a'),{project:'a'})
  await settle()
  p.choose('')
  p.nodes.pop.hidden=false
  p.change(sample('b','a','b'),{project:'b'})
  const count=p.calls.length
  await p.fire()
  assert.equal(p.nodes.pop.hidden,false)
  p.nodes.pop.hidden=true
  p.setPreview(true)
  await p.tick()
  assert.equal(p.calls.length,count)
  p.setPreview(false)
  await p.tick()
  assert.equal(p.picker().value,'')
  assert.equal(p.picker().children.length,3)
})
test('initial unknown identity retries only once and late focus cannot override latest focus',async()=>{
  const p=panel(sample('a','a','b'),{project:null,refresh:true})
  await settle()
  assert.equal(p.calls.filter(x=>x==='snapshot').length,2)
  let resolve
  p.change(null,new Promise(done=>resolve=done))
  await p.fire()
  p.change(null,{project:'b'})
  await p.fire()
  resolve({project:'a'})
  await settle()
  assert.equal(p.picker().value,'b')
})
test('demo ignores host focus, creation and removal',async()=>{
  const p=panel(sample('a','a'),{project:'a'})
  await settle()
  p.nodes.app.children[2].children.at(-1).click({stopPropagation(){}})
  const count=p.calls.length
  await p.fire()
  await p.fire('workspace.created')
  await p.fire('workspace.removed')
  assert.equal(p.picker().value,'demo')
  assert.equal(p.calls.length,count)
})
test('a workspace arriving during initial load is reconciled without waiting for the poll',async()=>{
  let finish
  const p=panel(new Promise(done=>finish=done),{project:'a'})
  p.change(sample('a','a','b'),{project:'b'})
  await p.fire()
  finish(sample('a','a'))
  await settle()
  assert.equal(p.picker().value,'b')
  assert.equal(p.calls.filter(op=>op==='snapshot').length,2)
})
test('opening a popup mid-refresh defers replacement until it closes',async()=>{
  const p=panel(sample('a','a'),{project:'a'})
  await settle()
  let finish
  p.change(new Promise(done=>finish=done),{project:'b'})
  await p.fire('workspace.created')
  p.nodes.pop.hidden=false
  finish(sample('b','a','b'))
  await settle()
  assert.equal(p.nodes.pop.hidden,false)
  assert.equal(p.picker().value,'a')
  p.nodes.pop.hidden=true
  p.change(sample('b','a','b'),{project:'b'})
  await p.tick()
  assert.equal(p.picker().value,'b')
})
