import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const script=readFileSync(new URL('../panel/app.js',import.meta.url),'utf8')
const tick=()=>new Promise(resolve=>setImmediate(resolve))
const all=(x)=>[x,...x.children.flatMap(all)]
const text=x=>all(x).map(n=>n.textContent||'').join(' ')
const find=(root,cls)=>all(root).filter(x=>x.className?.split(' ').includes(cls))
function node(tagName){
  return {tagName,children:[],hidden:true,attributes:{},style:{setProperty(){}},
    classList:{toggle(){},add(){}},add(){},contains(){return false},focus(){},
    append(x){this.children.push(x)},replaceChildren(){this.children=[]},
    getAttribute(k){return this.attributes[k]},setAttribute(k,v){this.attributes[k]=v},removeAttribute(k){delete this.attributes[k]},
    querySelector(s){return s==='.popbody'?find(this,'popbody')[0]:null},
    addEventListener(type,f){this['on'+type]=f},
    click(){this.onclick?.({currentTarget:this,stopPropagation(){}})}
  }
}
async function mount({profile=true,mask=false,files=[],flags=[],gaps=[],navigation=false}={}){
  const calls=[],previews=[]
  const view={
    version:'2.3.4',settings:{mask,imports:profile,activity:true,files:true,plans:true,realtime:true},
    profile:profile?{enabled:true,plans:17,artifacts:87}:undefined,
    projects:[{id:'sky',name:'Sky',stages:[],members:['owl']}],
    active:'sky',tasks:[],flags,gaps,events:[],files,
    people:[{id:'owl',name:'Owl',state:'idle'}]
  }
  const pending=new Map()
  let timer=0
  if(navigation){
    view.settings.navigate=true
    view.canNavigate=true
    view.people[0].ref='generic'
    view.people.push({id:'other',name:'Other',state:'idle',ref:'second'})
    view.projects[0].members.push('other')
    view.projects[0].links={owl:'scoped'}
    view.events=[{from:'owl',to:'other',source:'sender',target:'receiver',project:'sky',at:Date.now()-500,type:'handoff'}]
  }
  const elements={app:node('main'),pop:node('section'),toast:node('div')}
  const document={getElementById:id=>elements[id]||all(elements.app).find(x=>x.id===id),createElement:node,createElementNS:(_,t)=>node(t),addEventListener(){}}
  const orca={on(){},plugin:{request:async(op,input)=>{
    calls.push({op,input:structuredClone(input)})
    if(op==='snapshot')return structuredClone(view)
    if(op==='navigate')return {ok:true}
    if(op==='follow')return {project:view.active}
    if(op==='configure'){Object.assign(view.settings,input.settings);return {ok:true}}
    throw Error('Unexpected operation')
  }}}
  const window={orca,addEventListener(){},scrollTo(){},atlasReader:{isOpen:()=>false,open:f=>previews.push(f.id)}}
  runInNewContext(script,{document,window,scrollY:0,innerWidth:500,innerHeight:800,Option:class{},
    setTimeout(fn){pending.set(++timer,fn);return timer},clearTimeout(id){pending.delete(id)},setInterval(){}})
  await tick()
  const flush=()=>{for(const fn of pending.values())fn();pending.clear()}
  return {...elements,calls,previews,flush}
}
test('single clicks inspect without leaving the project, double clicks open only the requested conversation',async()=>{
  const f=await mount({navigation:true,files:[{actor:'owl',project:'sky',kind:'md',id:'file',name:'Plan'}]})
  const targets=[find(f.app,'node')[0],find(f.app,'track')[0],...find(f.app,'marker')]
  const routes=()=>f.calls.filter(c=>c.op==='navigate').map(c=>c.input.ref)
  assert.equal(targets.length,4)
  const event=(currentTarget,detail)=>({currentTarget,detail,clientX:60,clientY:60,stopPropagation(){},preventDefault(){}})
  for(const button of targets){
    button.onclick(event(button,1))
    f.flush()
    assert.equal(f.pop.hidden,false)
    if(button===targets[0])find(f.pop,'file')[0].click()
    find(f.pop,'icon')[0].click()
  }
  assert.deepEqual(routes(),[])
  assert.deepEqual(f.previews,['file'])
  for(const button of targets){
    button.onclick(event(button,1))
    button.onclick(event(button,2))
    await button.ondblclick(event(button,2))
    f.flush()
    assert.equal(f.pop.hidden,true)
  }
  assert.deepEqual(routes(),['scoped','scoped','sender','receiver'])
  targets[1].onkeydown({...event(targets[1],0),key:'Enter',shiftKey:true})
  assert.deepEqual(routes(),['scoped','scoped','sender','receiver','scoped'])
})
test('configuration shows the package version and opt-in local data, limiting details in anonymous mode',async()=>{
  for(const flags of [{profile:false},{mask:true},{}]){
    const {app,pop,calls}=await mount(flags)
    all(app).find(x=>x.id==='settings').click()
    const t=text(pop)
    assert.match(t,/v2\.3\.4/)
    const toggle=find(pop,'setting').find(row=>text(row).includes('导入本机资料'))
    if(!toggle){assert.equal(flags.profile,false);assert.match(t,/默认配置/);continue}
    assert.match(t,/独立配置已载入/)
    if(flags.mask)assert.doesNotMatch(t,/87 条成果记录|17 份计划/)
    else assert.match(t,/17 份计划 · 87 条成果记录/)
    const input=all(toggle).find(n=>n.tagName==='input')
    assert.equal(input.checked,true)
    input.checked=false
    await input.onchange()
    assert.deepEqual(calls.filter(c=>c.op==='configure').map(c=>c.input),[{settings:{imports:false}}])
  }
})
test('incomplete data is signaled in the workspace and in settings',async()=>{
  const {app,pop}=await mount({flags:['profile']})
  find(app,'warn')[0].click()
  assert.match(text(pop),/部分本机资料无法导入/)
  all(app).find(x=>x.id==='settings').click()
  assert.match(text(pop),/本机资料待核对/)
})
test('only a real gap shows global scope, source, impact and reason',async()=>{
  const clean=await mount()
  assert.doesNotMatch(text(clean.app),/全局记录未读全|部分数据不可用/)
  const {app,pop}=await mount({mask:true,flags:['partial'],gaps:[{source:'workers',reason:'read'},{source:'items',reason:'time'}]})
  assert.match(text(app),/全局记录未读全/)
  find(app,'warn')[0].click()
  assert.match(text(pop),/所有工作区.*调度记录 · 后续页面读取失败.*Bot 事项 · 读取超时.*执行位置/)
})
test('the timeline restores its preference and switches without reloading the graph',async()=>{
  const {app,calls}=await mount()
  const segment=()=>find(app,'time')[0]
  const pressed=()=>find(segment(),'segment').find(n=>n.getAttribute('aria-pressed')==='true')
  assert.equal(pressed().textContent,'真实时间')
  find(segment(),'segment')[0].click()
  await tick()
  assert.equal(pressed().textContent,'等距')
  assert.deepEqual(calls.filter(c=>c.op==='configure').map(c=>c.input),[{settings:{realtime:false}}])
  assert.equal(calls.filter(c=>c.op==='snapshot').length,1)
})
test('sort versions by delivery time and prevent unavailable archives from opening or revealing',async()=>{
  const file={actor:'owl',project:'sky',kind:'pdf',series:'edition',name:'Page'}
  const files=[
    {...file,id:'first',at:500,revision:'r1',unavailable:true},
    {...file,id:'second',at:800,revision:'r2',state:'working',progress:61}
  ]
  const {app,pop,calls,previews}=await mount({files})
  find(app,'node')[0].click()
  const [current,archive]=find(pop,'file')
  assert.match(text(current),/r2.*制作中.*61%.*最新/)
  assert.match(text(archive),/r1.*已归档/)
  assert.equal(archive.tagName,'div')
  archive.oncontextmenu({preventDefault(){}})
  assert.deepEqual(previews,[])
  assert.equal(calls.some(c=>c.op==='reveal'),false)
  current.click()
  assert.deepEqual(previews,['second'])
})
