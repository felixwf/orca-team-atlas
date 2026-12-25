(()=>{
'use strict'
const $=id=>document.getElementById(id)
const app=$('app'),pop=$('pop'),toast=$('toast')
const connected=typeof window.orca?.plugin?.request==='function'
const request=(op,input={})=>window.orca.plugin.request(op,input,{timeoutMs:40000})
let demo=!connected,source=null,project,selection,follow=true,busy=false,real=false,zoom=1,menu,lastToast
let charts,dirty=false,refreshList=false,focused,resize,followTimer,updated,epoch=0
let scaleSave=0,pendingDetail=null
const getPerson=id=>source.people.find(a=>a.id===id)
const getProject=id=>source.projects.find(a=>a.id===id)
const who=id=>getPerson(id)?.name||'未指定'
const where=id=>getProject(id)?.name||who(id)
const clock=(ms,day=false)=>ms?new Date(ms).toLocaleString('zh-CN',{month:day?'2-digit':undefined,day:day?'2-digit':undefined,hour:'2-digit',minute:'2-digit',hour12:false}):'时间未知'
const fraction=n=>n==null?'待核':Math.round(n*10)/10+'%'
const tokens=n=>n>=1e6?(n/1e6).toFixed(2)+'M':n>=1000?(n/1000).toFixed(1)+'k':String(n)
const costs=r=>r?.nanoUsd==null?'费用待核':(r.pricedTokens<r.tokens?'部分 ':'')+'≈$'+(r.nanoUsd/1e9).toFixed(r.nanoUsd<1e7?4:2)
const taskName=t=>(t.num?'#'+t.num+'  ':'')+t.name
const state=s=>({active:'进行中',done:'已完成',working:'工作中',waiting:'等待',idle:'空闲',planned:'待开始',canceled:'已取消'})[s]||'未知'
const kind=t=>({handoff:'交接',question:'提问',status:'反馈'})[t]||'协作'
const total=(actor,p=project)=>source.usage?.totals.find(r=>r.actor===actor&&r.project===p?.id)
const el=(par,tag,cls='',value='')=>{
  const x=document.createElement(tag)
  if(cls)x.className=cls
  if(value!==''&&value!=null)x.textContent=value
  par?.append(x)
  return x
}
const div=(p,c,v)=>el(p,'div',c,v)
const note=(p,v)=>div(p,'note',v)
const action=(p,label,fn,cls='',tip='')=>{
  const x=el(p,'button',cls,label)
  x.type='button'
  if(tip){x.title=tip;x.setAttribute('aria-label',tip)}
  x.addEventListener('click',e=>{e.stopPropagation();fn(e)})
  return x
}
const svg=(p,name,attrs)=>{
  const x=document.createElementNS('http://www.w3.org/2000/svg',name)
  for(const [key,v] of Object.entries(attrs))x.setAttribute(key,v)
  p.append(x)
  return x
}
function logo(p,b){
  const ai=b?.ai
  const chip=el(p,'span','logo')
  chip.title=ai||'未识别模型'
  if(ai&&$('pu-ai-'+ai)){
    const shape=svg(chip,'svg',{viewBox:'0 0 24 24','aria-hidden':'true'})
    svg(shape,'use',{href:'#pu-ai-'+ai,width:24,height:24})
  }else chip.textContent=b?.project?'AI':Array.from(b?.name||'?')[0]
  return chip
}
function tell(text){
  clearTimeout(lastToast)
  toast.textContent=text
  toast.hidden=false
  lastToast=setTimeout(()=>toast.hidden=true,3500)
}
function close(){
  cancelDetail()
  menu?.remove();menu=null;pop.hidden=true;pop.replaceChildren()
  if(focused?.isConnected)focused.focus({preventScroll:true})
  focused=null
}
function place(x,at){
  const r=at.currentTarget?.getBoundingClientRect?.()
  const left=at.detail||!r?at.clientX:r.left+r.width/2
  const top=at.detail||!r?at.clientY:r.top+r.height/2
  const w=x.offsetWidth,h=x.offsetHeight
  x.style.left=Math.max(6,Math.min(innerWidth-w-6,left+12+w<innerWidth?left+10:left-w-10))+'px'
  x.style.top=Math.max(6,Math.min(innerHeight-h-6,top+12+h<innerHeight?top+10:top-h-10))+'px'
}
function show(at,title,draw){
  const next=at.currentTarget
  if(!pop.contains(next))focused=next
  menu?.remove();menu=null
  pop.replaceChildren()
  pop.hidden=false
  pop.setAttribute('aria-label',title)
  const top=div(pop,'row pophead')
  el(top,'strong','grow',title)
  const exit=action(top,'×',close,'icon','关闭')
  const body=div(pop,'popbody')
  draw(body)
  place(pop,at)
  exit.focus({preventScroll:true})
}
function select(p,label,items,selected,fn){
  const x=el(p,'select')
  x.setAttribute('aria-label',label)
  for(const [id,text] of items)x.add(new Option(text,id))
  x.value=selected||''
  x.onchange=()=>fn(x.value)
  return x
}
function progress(p,n){
  const x=div(p,'progress')
  div(x,'').style.width=Math.min(100,Math.max(0,n||0))+'%'
}
async function go(ref){
  if(!canGo(ref))return false
  try{
    const r=await request('navigate',{ref})
    if(r.ok){if(r.home)tell('未定位专属对话，已打开该 Bot 的主页');return true}
  }catch{}
  tell('无法安全定位目标，仅显示详情')
  return false
}
function canGo(ref){
  return !!(ref&&!demo&&source&&!source.settings.mask&&source.settings.navigate&&source.canNavigate)
}
function cancelDetail(){
  if(pendingDetail!==null)clearTimeout(pendingDetail)
  pendingDetail=null
}
// Keep the hit target stable until the second click. A popup can cover the
// target in a narrow sidebar. DOM event.currentTarget expires after dispatch.
function inspectAction(parent,actor,ref,draw,cls,label){
  const enabled=canGo(ref)
  const target=actor.project?'工作区':'对话'
  const hint=enabled?' · 双击打开'+target+'（Shift+Enter）':''
  const button=action(parent,'',e=>{
    cancelDetail()
    if(!enabled||!e.detail)return draw(e)
    if(e.detail>1)return
    const at={currentTarget:button,detail:e.detail,clientX:e.clientX,clientY:e.clientY}
    pendingDetail=setTimeout(()=>{
      pendingDetail=null
      if(button.isConnected!==false)draw(at)
    },300)
  },cls,label+' · 单击查看详情'+hint)
  if(enabled){
    const jump=async e=>{
      e.preventDefault()
      e.stopPropagation()
      cancelDetail()
      if(!pop.hidden)close()
      const at={currentTarget:button,detail:e.detail,clientX:e.clientX,clientY:e.clientY}
      if(!await go(ref)&&button.isConnected!==false&&pop.hidden&&!window.atlasReader.isOpen()&&pendingDetail===null)draw(at)
    }
    button.addEventListener('dblclick',jump)
    button.addEventListener('keydown',e=>{
      if(e.key==='Enter'&&e.shiftKey){
        e.preventDefault()
        if(!e.repeat)void jump(e)
      }
    })
    button.setAttribute('aria-keyshortcuts','Shift+Enter')
  }
  return button
}
function files(p,items){
  if(!items.length)return
  const ordered=[...items].sort((a,b)=>b.at-a.at)
  const newest=ordered.find(f=>!f.unavailable&&f.kind!=='folder')
  el(p,'h4','','成果 · 从新到旧')
  const versions=new Map()
  const multiple=new Set(),series=new Map()
  for(const f of ordered)if(f.series&&!f.unavailable&&!series.has(f.series))series.set(f.series,f.id)
  for(const f of ordered)if(f.series&&series.has(f.series)&&series.get(f.series)!==f.id)multiple.add(f.series)
  for(const f of ordered){
    const key=f.revision||String(Math.floor(f.at/1800000))
    if(!f.unavailable&&!versions.has(key))versions.set(key,versions.size)
    const index=versions.get(key)
    const readOnly=f.unavailable||f.kind==='folder'
    const x=readOnly?div(p,'file archived'):action(p,'',e=>{
      if(demo)return tell('演示使用虚构文件，不读取磁盘')
      if(source.settings.mask)return tell('匿名模式下已停用预览')
      window.atlasReader.open(f,e.currentTarget)
    },'file','预览 '+f.name)
    if(!readOnly){
      x.style.setProperty('--shade',Math.max(4,18-index*5)+'%')
      if(!index)x.classList.add('latest')
    }
    el(x,'span','paper',f.kind==='folder'?'目录':String(f.kind||'FILE').toUpperCase().slice(0,4))
    const text=div(x,'grow')
    el(text,'strong','',f.name)
    const status=f.unavailable?'':({working:'制作中',ready:'待验收',blocked:'受阻'})[f.state]
    const parts=[f.revision,clock(f.at,true),status,f.progress!=null?fraction(f.progress):'']
    div(text,'small',parts.filter(Boolean).join(' · '))
    if(!f.unavailable&&f.progress!=null&&f.progress<100)progress(text,f.progress)
    if(readOnly){
      const reason=f.unavailable?'原件不可用，仅保留记录':'目录仅显示记录'
      x.title=reason
      x.oncontextmenu=e=>{e.preventDefault();tell(reason)}
      el(x,'span','badge',f.unavailable?'已归档':'仅记录')
      continue
    }
    if(newest===f||multiple.has(f.series)&&series.get(f.series)===f.id)el(x,'span','badge','最新')
    x.oncontextmenu=e=>{
      e.preventDefault()
      if(demo||source.settings.mask)return tell('演示或匿名模式下已停用定位')
      menu?.remove()
      menu=div(document.body,'context')
      const finder=action(menu,'在 Finder 中显示',async()=>{
        menu?.remove();menu=null
        try{if((await request('reveal',{id:f.id})).ok)return}catch{}
        tell('当前文件无法定位')
      })
      if(f.quickLook)action(menu,'快速查看',()=>{
        menu?.remove();menu=null
        window.atlasReader.open(f,x,true)
      })
      place(menu,e)
      finder.focus()
    }
  }
}
function taskDetails(x,t){
  const row=div(x,'row')
  el(row,'strong','grow',who(t.actor))
  el(row,'span','badge '+t.status,state(t.status))
  const p=getProject(t.project)
  note(x,'所属项目 · '+(p?.name||'待归属')+(t.source==='manual'?'（手动）':''))
  div(x,different(t)?'alert':'note','执行位置 · '+(t.locations.map(where).join('、')||'暂无调度记录'))
  if(t.source==='conflict')note(x,'发现多个项目来源，暂不自动归属。')
  if(!demo){
    el(x,'h4','','调整此事项的显示归属')
    select(x,'手动归属',[['','自动识别'],...source.projects.map(q=>[q.id,q.name])],t.source==='manual'?t.project:'',id=>save({task:t.id,project:id||null}))
    note(x,'不会移动会话、文件或历史费用。')
    if(source.settings.navigate&&source.canNavigate&&!source.settings.mask)action(x,'打开负责人的对话 ↗',()=>go(t.ref),'soft')
  }
  files(x,source.files.filter(f=>f.task===t.id))
}
function taskLink(p,t){
  const b=action(p,'',e=>show(e,taskName(t),x=>taskDetails(x,t)),'item row')
  el(b,'span','grow',taskName(t))
  el(b,'span',different(t)?'alert':'small',different(t)?'跨区执行 ›':state(t.status)+' ›')
}
function different(t){
  return t.project&&t.locations.some(k=>k!==t.project)
}
function actorInfo(e,a,p=project){
  show(e,a.name,x=>{
    const line=div(x,'row')
    logo(line,a)
    el(line,'span','grow',a.ai||'模型未知')
    el(line,'span','badge '+a.state,a.paused?'已暂停':state(a.state))
    const tasks=source.tasks.filter(t=>t.actor===a.id&&(!p||t.project===p.id))
    const outputs=source.files.filter(f=>f.actor===a.id&&(!p||f.project===p.id))
    if(p){
      const r=total(a.id,p)
      note(x,p.name+(p.owner===a.id?' · 项目接管':'')+(r?' · '+r.tokens.toLocaleString()+' tokens · '+costs(r):''))
      for(const s of p.stages.filter(s=>s.actor===a.id&&s.state==='active')){
        div(x,'highlight',s.name+' · '+(s.progress==null?'进行中':fraction(s.progress)))
        progress(x,s.progress)
      }
    }
    files(x,outputs)
    if(!outputs.length)note(x,source.settings.files?'暂无可核对的成果文件':'可在设置中开启成果文件')
    if(!p){
      for(const q of source.projects.filter(q=>q.members.includes(a.id))){
        const r=total(a.id,q)
        action(x,q.name+(r?' · '+tokens(r.tokens)+' · '+costs(r):'')+' ›',()=>switchTo(q.id),'item')
      }
    }
    if(tasks.length){
      el(x,'h4','','负责事项 · '+tasks.length)
      tasks.forEach(t=>taskLink(x,t))
    }
    const older=(source.history||[]).filter(t=>t.actor===a.id&&(!p||t.project===p.id))
    if(older.length)note(x,'另有 '+older.length+' 条已归档记录，仅保留标识与时间。')
  })
}
function stageInfo(e,s){
  show(e,s.name,x=>{
    const tag=div(x,'row')
    const owners=Array.isArray(s.owners)?s.owners.filter(getPerson).map(who):[]
    el(tag,'strong','grow',owners.join('、')||(s.actor?who(s.actor):s.owner||'待分配'))
    el(tag,'span','badge '+s.state,state(s.state))
    note(x,(s.weight?'权重 '+s.weight+' · ':'')+(s.progress==null?'暂无进度':fraction(s.progress)))
    if(s.progress!=null)progress(x,s.progress)
    const t=source.tasks.find(t=>t.id===s.task)
    if(t)taskLink(x,t)
    files(x,source.files.filter(f=>s.files.includes(f.id)))
    if(!s.files.length)note(x,source.settings.files?'暂无可核对的成果文件':'可在设置中开启成果文件')
  })
}
function usagePanel(parent,p){
  if(!source.settings.usage)return
  const entries=(source.usage?.totals||[]).filter(r=>r.project===p.id).sort((a,b)=>b.tokens-a.tokens)
  const sum=entries.reduce((n,r)=>n+r.tokens,0),pricedTokens=entries.reduce((n,r)=>n+r.pricedTokens,0)
  const nanoUsd=pricedTokens?entries.reduce((n,r)=>n+(r.nanoUsd||0),0):null
  const label=sum?tokens(sum)+' tokens · '+costs({tokens:sum,nanoUsd,pricedTokens}):'用量待核'
  action(parent,label+' ›',e=>show(e,'项目用量 · '+p.name,x=>{
    if(!sum)note(x,'没有可确认的已完成回合，请检查数据来源和权限。')
    else div(x,'highlight',sum.toLocaleString()+' tokens · '+costs({tokens:sum,nanoUsd,pricedTokens}))
    for(const r of entries){
      const row=div(x,'row portion')
      logo(row,getPerson(r.actor))
      el(row,'strong','grow',who(r.actor))
      el(row,'span','',fraction(100*r.tokens/sum))
      progress(x,100*r.tokens/sum)
      note(x,[tokens(r.tokens)+' tokens',costs(r),nanoUsd&&r.nanoUsd!=null?'费用占 '+fraction(100*r.nanoUsd/nanoUsd):'',r.models?.join(' / ')].filter(Boolean).join(' · '))
    }
    note(x,'仅含可归属的已完成回合。美元按内置费率估算，费用占比只计已定价部分。')
    if(source.usage?.mixed||source.usage?.missing)note(x,'本机有跨项目混合回合或缺失记录，未计入。')
  }),'soft usage')
}

function net(box,actors,events){
  const width=Math.max(318,box.clientWidth),wide=innerWidth>=960
  const n=actors.length,radial=n>=3&&n<=7
  const cols=Math.max(3,Math.floor(width/(wide?130:108)))
  const height=radial?(wide?390:320):Math.max(128,Math.ceil(n/cols)*(wide?123:107)+12)
  const plane=div(box,'plane')
  plane.style.width=width+'px'
  plane.style.height=height+'px'
  const g=svg(plane,'svg',{width,height,'aria-hidden':'true'})
  const positions=new Map()
  for(const [i,b] of actors.entries()){
    let x,y
    if(radial){
      const angle=Math.PI*2*(i-1)/(n-1)-Math.PI/2
      x=width/2+(i?(width/2-57)*Math.cos(angle):0)
      y=height/2+(i?(wide?135:109)*Math.sin(angle):0)-7
    }else{
      const perRow=Math.min(cols,n-Math.floor(i/cols)*cols)
      x=(i%cols+0.5)*width/perRow
      y=(wide?58:50)+Math.floor(i/cols)*(wide?123:107)
    }
    positions.set(b.id,{x,y})
  }
  if(radial)svg(g,'ellipse',{cx:width/2,cy:height/2-7,rx:width/2-57,ry:wide?135:109,class:'orbit'})
  const pairs=new Map()
  for(const e of events){
    const k=[e.from,e.to].sort().join(':')
    if(!pairs.has(k))pairs.set(k,{from:e.from,to:e.to,usage:new Map()})
    if(e.usage)pairs.get(k).usage.set(e.usage.group,e.usage.tokens)
  }
  for(const l of pairs.values())l.weight=[...l.usage.values()].reduce((a,b)=>a+b,0)
  const high=Math.max(1,...[...pairs.values()].map(l=>l.weight))
  for(const {from,to,weight} of pairs.values()){
    const a=positions.get(from),b=positions.get(to)
    if(!a||!b)continue
    const bend=Math.min(Math.abs(a.x-b.x)+8,56)
    svg(g,'path',{d:'M'+a.x+' '+a.y+' Q'+((a.x+b.x)/2+10)+' '+((a.y+b.y)/2-bend*0.55)+' '+b.x+' '+b.y,
      class:weight?'edge':'edge unmeasured','stroke-width':weight?1+Math.sqrt(weight/high)*5.5:1.35})
  }
  for(const b of actors){
    const {x,y}=positions.get(b.id)
    const node=inspectAction(plane,b,project?.links?.[b.id]||b.ref,e=>actorInfo(e,b),'node '+(b.project?'central ':'')+b.state,b.name+' · '+(b.paused?'已暂停':state(b.state)))
    node.style.left=x+'px';node.style.top=y+'px'
    const mark=logo(node,b)
    if(b.state!=='idle')el(mark,'i',b.state)
    el(node,'strong','',b.project&&project?'项目 AI':b.name)
    const r=total(b.id)
    if(project&&source.settings.usage)el(node,'small','',r?tokens(r.tokens)+' · '+costs(r):'用量待核')
  }
}
function history(box,actors,events){
  const top=div(box,'row')
  el(top,'h3','grow','协作时序')
  for(const [v,label] of [[false,'等距'],[true,'真实时间']]){
    const x=action(top,label,async()=>{
      if(v===real||busy)return
      real=v
      box.replaceChildren()
      history(box,actors,events)
      box.querySelector('.segment[aria-pressed=true]')?.focus({preventScroll:true})
      if(demo)return
      const stamp=++scaleSave
      try{
        const result=await request('configure',{settings:{realtime:v}})
        if(!result?.ok)throw Error()
        if(!demo&&stamp===scaleSave&&source)source.settings.realtime=v
      }catch{
        if(!demo&&stamp===scaleSave)tell('时间轴已切换，偏好未保存')
      }
    },'segment')
    x.setAttribute('aria-pressed',String(v===real))
  }
  action(top,'1×',()=>{zoom=1;redraw()},'icon','重置缩放')
  if(!events.length){
    note(box,'还没有能确认双方和所属项目的交接记录。')
    return
  }
  const block=div(box,'row chart')
  const names=div(block,'names'),viewport=div(block,'viewport')
  const ids=new Set(events.flatMap(e=>[e.from,e.to]))
  const rows=actors.filter(a=>ids.has(a.id))
  const line=innerWidth>=960?70:46,start=events[0].at,now=Math.max(updated,events.at(-1).at+1)
  const height=rows.length*line+34
  const position=new Map()
  for(const [i,a] of rows.entries()){
    position.set(a.id,i*line+line/2+31)
    const row=inspectAction(names,a,project?.links?.[a.id]||a.ref,e=>actorInfo(e,a),'track',a.name)
    logo(row,a)
    const text=div(row,'grow')
    el(text,'strong','',a.project?'项目 AI':a.name)
    const r=total(a.id)
    if(source.settings.usage)el(text,'small','',r?tokens(r.tokens)+' · '+costs(r):'待核')
  }
  const high=Math.max(1,...events.map(e=>e.usage?.tokens||0))
  function draw(){
    viewport.replaceChildren()
    const width=Math.max(viewport.clientWidth,Math.min(90000,Math.max(events.length*43+40,viewport.clientWidth)*zoom))
    const area=div(viewport,'area')
    area.style.width=width+'px'
    area.style.height=height+'px'
    const layer=svg(area,'svg',{width,height,'aria-hidden':'true'})
    const span=width-61
    const axis=(x,t,cls)=>{
      const tag=el(area,'span','tick '+cls,t)
      tag.style.left=x+'px'
      svg(layer,'line',{x1:x,x2:x,y1:24,y2:height-3,class:'guide '+cls})
    }
    for(const y of position.values())svg(layer,'line',{x1:0,x2:width,y1:y,y2:y,class:'lane'})
    axis(width-24,'现在','now')
    const long=now-start>86400000
    const interval=long?98:62
    if(real){
      const count=Math.min(240,Math.max(1,Math.floor(span/interval)))
      for(let i=0;i<count;i++)axis(23+i*span/count,clock(start+(now-start)*i/count,long),'')
    }
    let prev=-1000
    const last=new Map()
    for(const e of events){last.set(e.from,e.id);last.set(e.to,e.id)}
    events.forEach((e,i)=>{
      const x=23+span*(real?(e.at-start)/(now-start):i/events.length)
      if(!real&&x-prev>interval&&x<width-65){axis(x,clock(e.at,long),'');prev=x}
      const a=position.get(e.from),b=position.get(e.to)
      const weight=e.usage?.tokens||0
      const d='M'+x+' '+a+' C'+(x+20)+' '+a+','+(x+10)+' '+b+','+(x+30)+' '+b
      svg(layer,'path',{d,class:'branch '+(weight?'':'unmeasured ')+(e.type==='status'?'reply':''),'stroke-width':weight?1+Math.pow(weight/high,.7)*9:1.6})
      for(const [id,left,y,ref] of [[e.from,x,a,e.source],[e.to,x+30,b,e.target]]){
        const actor=getPerson(id)
        const marker=inspectAction(area,actor,ref||actor.ref,ev=>{
          show(ev,who(e.from)+' → '+who(e.to),x=>{
            note(x,clock(e.at,true)+' · '+kind(e.type))
            if(source.settings.usage)note(x,weight?'发送回合 · '+tokens(weight)+' tokens，整回合只累计一次':'发送回合用量待核')
            const t=source.tasks.find(t=>t.id===e.task&&t.project===e.project)
            if(t){
              taskLink(x,t)
              files(x,source.files.filter(f=>f.task===t.id))
            }
            action(x,'查看 '+actor.name+' 的项目成果 ›',ee=>actorInfo(ee,actor,project),'item')
          })
        },'marker '+(id===e.to?'arrival':''),actor.name+' · '+kind(e.type)+' · '+clock(e.at,true))
        marker.style.left=left+'px';marker.style.top=y+'px'
        if(actor.state==='working'&&last.get(id)===e.id)marker.classList.add('live')

      }
    })
  }
  draw()
  viewport.scrollLeft=viewport.scrollWidth
  viewport.addEventListener('wheel',e=>{
    if(!e.deltaY&&!e.deltaX)return
    e.preventDefault()
    if(e.shiftKey||Math.abs(e.deltaX)>Math.abs(e.deltaY)){viewport.scrollLeft+=e.deltaX||e.deltaY;return}
    const px=e.clientX-viewport.getBoundingClientRect().left
    const at=(viewport.scrollLeft+px)/viewport.scrollWidth
    zoom=Math.max(.15,Math.min(28,zoom*Math.exp(-Math.min(240,Math.max(-240,e.deltaY))*.003)))
    draw()
    viewport.scrollLeft=at*viewport.scrollWidth-px
  },{passive:false})
  note(box,'滚轮缩放 · Shift + 滚轮横移'+(source.settings.usage?' · 线宽按回合 tokens，虚线待核':' · 虚线表示未计量'))
}
function projects(p){
  const panel=div(p,'panel')
  const header=div(panel,'row wrap')
  el(header,'h3','grow',project.mode==='plan'?'项目进展':'事项完成率')
  usagePanel(header,project)
  if(project.planError)note(panel,'计划格式有误或共享目录缺少项目键，已回退到事项。')
  const steps=project.stages
  if(!steps.length){note(panel,'暂无计划或已归属事项。可在设置中开启项目计划。');return}
  const stats=div(panel,'row stats')
  el(stats,'strong','percent',(project.partial?'≥ ':'')+fraction(project.percent))
  const right=div(stats,'grow')
  const active=steps.filter(s=>s.state==='active')
  const remaining=steps.filter(s=>s.state!=='done').length
  const label=active.length?active[0].name+(active[0].progress!=null?' '+fraction(active[0].progress):'')+(active.length>1?' 等 '+active.length+' 项':''):remaining?'待推进':'全部完成'
  const line=div(right,'row')
  el(line,'strong','grow truncate',label)
  el(line,'span','small','剩 '+remaining+' / '+steps.length+(project.mode==='plan'?' 阶段':' 项'))
  progress(right,project.percent)
  if(project.partial)note(panel,'部分阶段进度未知，当前显示已确认的下限。')
  const strip=div(panel,'steps')
  for(const [i,s] of steps.entries()){
    const btn=action(strip,'',e=>stageInfo(e,s),'stage '+s.state,s.name)
    el(btn,'span','stepno',s.state==='done'?'✓':String(i+1).padStart(2,'0'))
    el(btn,'strong','truncate',s.name)
    el(btn,'small','',s.progress==null?state(s.state):fraction(s.progress))
  }
  const first=strip.querySelector('.active')
  if(first&&first.offsetLeft+first.offsetWidth>strip.clientWidth)strip.scrollLeft=first.offsetLeft-52
}
function redraw(){
  if(!source||!charts)return
  charts.replaceChildren()
  const all=!project
  charts.classList.toggle('split',!all)
  const members=all?source.people:project.members.map(getPerson).filter(Boolean)
  const events=source.events.filter(e=>all||e.project===project.id)
  const netBox=div(charts,'panel mesh')
  const labels=div(netBox,'row')
  el(labels,'h3','grow','协作网络')
  el(labels,'span','small',members.length+' 个角色')
  el(labels,'span','livecount',members.filter(b=>b.state==='working').length+' 工作中')
  if(members.length)net(div(netBox,'net'),members,events)
  else note(netBox,'还没有可显示的角色。')
  if(all){
    const summary=div(charts,'panel')
    el(summary,'h3','','项目概览')
    for(const p of source.projects){
      const b=action(summary,'',()=>switchTo(p.id),'row item')
      el(b,'strong','grow',p.name)
      el(b,'span','small',(p.mode==='plan'?'计划':'事项')+' · '+(p.partial?'≥ ':'')+fraction(p.percent)+' ›')
    }
    if(!source.projects.length)note(summary,'尚未发现本机项目，请先在 Orca 中打开一个工作区。')
  }else{
    projects(charts)
    history(div(charts,'panel time'),members,events)
  }
}

function options(e){
  show(e,'本机设置',x=>{
    action(x,demo?'返回本机视图':'查看虚构演示',()=>{if(connected)toggleDemo();else tell('请在 Orca 中加载插件以连接本机数据')},'soft')
    if(demo){note(x,'此视图仅使用内置样例，已停用本机读写和跳转。');return}
    const profile=source.profile
    const info=div(x,'row profile')
    el(info,'strong','grow',source.flags.includes('profile')?'本机资料待核对':profile?.enabled?'独立配置已载入':profile?'独立配置未启用':'默认配置')
    if(source.version)el(info,'span','badge','v'+source.version)
    if(profile?.enabled&&!source.settings.mask&&source.settings.imports){
      const counts=[]
      if(source.settings.plans&&Number.isSafeInteger(profile.plans))counts.push(profile.plans+' 份计划')
      if(source.settings.files&&Number.isSafeInteger(profile.artifacts))counts.push(profile.artifacts+' 条成果记录')
      if(counts.length)note(x,'本机导入 · '+counts.join(' · '))
    }
    note(x,'偏好保存在当前插件中。项目资料仅在本机处理。')
    for(const [key,title,info] of [
      ['mask','匿名展示','隐藏名称并停用文件打开和对话跳转。时间、数量、关系仍可见。'],
      ['navigate','点击联动','选择项目时切换工作区。单击角色或时序节点看详情，双击或按 Shift+Enter 打开对应对话或工作区。'],
      ['activity','协作记录','读取本机事项、会话索引、交接和调度记录。'],
      ['turns','跨会话归属','核对本机 Orca 回合时间与交接回执。'],
      ['usage','用量估算','读取本机模型计量记录和日志，按已确认回合计算。'],
      ...(profile?[['imports','导入本机资料','按下方开关显示独立配置中的计划和成果。关闭后保留原始资料。']]:[]),
      ['plans','项目计划','读取各项目根目录的 team-atlas.json。'],
      ['files','成果文件','单击优先在 Orca 打开。右键可在 Finder 中显示，部分格式支持快速查看。'],
      ['archive','自动归档','保留已完成事项的标识和时间，最长 90 天。关闭即清除。']
    ]){
      const line=el(x,'label','row setting')
      const content=div(line,'grow')
      el(content,'strong','',title)
      note(content,info)
      const input=el(line,'input')
      input.type='checkbox'
      input.checked=!!source.settings[key]
      input.disabled=(!source.settings.activity&&['turns','archive','usage'].includes(key))||key==='navigate'&&!source.canNavigate
      input.onchange=()=>save({settings:{[key]:input.checked}})
    }
    if(!source.canNavigate)note(x,'尚未获得工作区写入权限，点击仅查看详情。')
    if(project&&!source.settings.mask)note(x,'当前计划的项目键 · '+project.id)
    action(x,'重置设置、归属与归档',ev=>show(ev,'清除插件本机记录？',body=>{
      note(body,'将清除偏好、手动归属和插件归档索引。原始项目、会话和外部配置文件均保留。')
      action(body,'确认重置',()=>save({reset:true}),'soft')
    }),'item')
  })
}
async function save(input){
  if(demo||busy){tell('请稍后重试');return}
  epoch++
  busy=true
  const reopen=input.settings&&pop.getAttribute('aria-label')==='本机设置'
  const previous=pop.querySelector('.popbody')?.scrollTop||0
  close()
  if(input.settings?.mask||input.reset){source=null;charts=null;app.replaceChildren();note(app,'正在更新设置…')}
  try{
    if(!(await request('configure',input))?.ok)throw Error()
  }catch{tell('设置未保存，请重试')}
  finally{busy=false}
  await reload()
  if(reopen&&source){$('settings')?.click();const pane=pop.querySelector('.popbody');if(pane)pane.scrollTop=previous}
}
function switchTo(id,navigate=true){
  if(busy){tell('正在读取数据，请稍候');return}
  epoch++
  close()
  selection=id;zoom=1
  follow=!!id&&(!navigate||!!(source.settings.navigate&&source.canNavigate&&!source.settings.mask))
  render()
  if(navigate&&project)go(project.ref)
}
function toggleDemo(){
  if(!connected||busy)return
  clearTimeout(followTimer)
  dirty=refreshList=false
  epoch++;close()
  demo=!demo;source=null;selection=undefined;follow=true;zoom=1;real=false
  reload()
}
function render(){
  const view=source
  if(!view)return
  app.replaceChildren()
  project=getProject(selection)
  if(!project)selection=''
  const bar=div(app,'row bar')
  const stamp=svg(bar,'svg',{width:24,height:24,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':1.7,'aria-hidden':'true'})
  svg(stamp,'path',{d:'M5 16 10 7M14 7l5 9M7 18h10M12 11v5M9.5 13.5h5'})
  for(const [cx,cy] of [[12,5],[5,18],[19,18]])svg(stamp,'circle',{cx,cy,r:2.6})
  el(bar,'h2','grow','协作星图')
  if(demo)action(bar,connected?'退出演示':'虚构演示',connected?toggleDemo:options,'badge')
  else if(view.settings.mask)el(bar,'span','badge','匿名')
  action(bar,'↻',()=>reload(),'icon','刷新')
  action(bar,'⚙',options,'icon','本机设置').id='settings'
  const nav=div(app,'row nav')
  select(nav,'切换项目',[['','全部工作区'],...view.projects.map(p=>[p.id,p.name])],selection,id=>switchTo(id))
  if(!demo){
    const btn=action(nav,'跟随',()=>{
      epoch++
      follow=!follow
      render()
      if(follow)void sync()
    },'segment','跟随当前工作区')
    btn.setAttribute('aria-pressed',String(follow))
  }
  const missing=view.tasks.filter(t=>!t.project)
  const cross=view.tasks.filter(t=>different(t)&&(!project||t.project===project.id))
  for(const [label,items,cls] of [['待归属',missing,'soft'],['跨区执行',cross,'warn']]){
    if(items.length)action(nav,label+' '+items.length,e=>show(e,label,x=>{
      note(x,items===missing?'全局未归属事项，可逐项手动指定显示项目。':'任务归属与调度记录中的执行工作区不同，点击查看。')
      items.forEach(t=>taskLink(x,t))
    }),cls)
  }
  if(view.flags.length)action(app,view.flags.includes('partial')?'全局记录未读全 · 查看原因':'部分数据不可用 · 查看原因',e=>show(e,'数据范围',x=>{
    const sources={host:'工作区状态',worktrees:'工作区清单',bots:'Bot 清单',messages:'协作消息',workers:'调度记录',items:'Bot 事项',chats:'Bot 会话',activity:'Bot 事项和会话'}
    const reasons={limit:'超过单次刷新范围',time:'读取超时',cursor:'无法继续翻页',read:'后续页面读取失败',changed:'翻页时记录有变动，已跳过冲突项'}
    for(const f of view.flags){
      if(f==='partial'){
        note(x,'以下提示覆盖所有工作区，当前项目的数据可能已齐全。')
        for(const g of view.gaps||[])note(x,(sources[g.source]||'协作记录')+' · '+(reasons[g.reason]||'未读全'))
        if(view.gaps?.some(g=>g.source==='workers'))note(x,'部分事项可能缺少执行位置。')
        if(view.settings.archive)note(x,'已保留原归档，记录读全后自动恢复写入。')
      }else note(x,({profile:'部分本机资料无法导入。请检查独立配置和数据文件的格式、权限与项目归属。',storage:'无法更新插件存储。',ambiguous:'存在同名 Bot，已跳过不明确的查询。',worktrees:'未读取到 Orca CLI 工作区，请检查安装位置。',bots:'未读取到 Bot 清单。'})[f]||(sources[f]||'部分协作记录')+'暂时不可用。')
    }
  }),'warn')
  if(!view.settings.activity){
    const splash=div(app,'welcome')
    el(splash,'strong','','已识别 '+view.projects.length+' 个项目 · '+view.people.filter(b=>!b.project).length+' 个 Bot')
    note(splash,'默认只读取工作区和 Bot 清单。开启本机协作记录后可查看事项、调度位置和交接时序。')
    action(splash,'开启协作记录',()=>save({settings:{activity:true}}),'primary')
    action(splash,'查看演示',toggleDemo,'soft')
  }
  charts=div(app,'plots')
  redraw()
  div(app,'foot','本机视图  ·  '+(demo?'虚构数据':clock(updated)+' 更新  ·  每 30 秒刷新'))
}
// A background refresh cannot dismiss details, change an open preview or
// replace a picker while the user is choosing an entry.
function interacting(){
  return pendingDetail!==null||!pop.hidden||window.atlasReader.isOpen()||document.activeElement?.tagName==='SELECT'
}
async function reload(reconciling=false){
  if(busy||window.atlasReader.isOpen())return
  epoch++
  refreshList=false
  close()
  const lane=app.querySelector('.viewport')
  const left=lane?.scrollLeft,nearEnd=lane&&lane.scrollLeft+lane.clientWidth>lane.scrollWidth-5
  const old=selection,top=scrollY
  busy=true;app.setAttribute('aria-busy','true')
  try{
    const view=demo?window.makeAtlasDemo():await request('snapshot')
    if(!Array.isArray(view?.projects))throw Error()
    if(source&&interacting()){dirty=refreshList=true;return}
    source=view
    if(!demo)real=view.settings.realtime===true
    if(selection===undefined||selection&&!getProject(selection)){
      selection=follow?(view.active||view.projects[0]?.id||''):''
    }else if(follow&&view.active&&getProject(view.active))selection=view.active
    if(old!==selection)zoom=1
    updated=Date.now()
    render()
    const area=app.querySelector('.viewport')
    if(old===selection&&area&&left!=null&&!nearEnd)area.scrollLeft=left
    if(old===selection)window.scrollTo(0,top)
  }catch{
    if(source&&interacting()){dirty=refreshList=true;return}
    source=charts=null;app.replaceChildren()
    note(app,'无法读取本机数据，请检查 Orca 连接和插件权限。')
    action(app,'重新读取',()=>reload(),'primary')
    if(connected)action(app,'查看演示',toggleDemo,'soft')
  }finally{busy=false;app.removeAttribute('aria-busy')}
  if(!demo&&source&&(follow||dirty))void sync(!reconciling||dirty)
}
async function sync(canReload=true){
  if(demo)return
  if(busy||document.hidden||interacting()){dirty=true;return}
  if(!source)return
  dirty=false
  if(refreshList)return reload(true)
  const key=++epoch
  try{
    const result=await request('follow')
    if(key!==epoch||demo||busy||!source)return
    if(document.hidden||interacting()){dirty=true;return}
    // Resolve a newly focused workspace against a fresh snapshot once.
    // A persistent unknown/remote focus must never cause a reload loop.
    if(canReload&&(result?.refresh===true||result?.project&&!getProject(result.project)))return reload(true)
    if(follow&&result?.project&&selection!==result.project&&getProject(result.project))switchTo(result.project,false)
  }catch{}
}
document.addEventListener('pointerdown',e=>{
  cancelDetail()
  if(!menu?.contains(e.target)){menu?.remove();menu=null}
  if(!pop.hidden&&!pop.contains(e.target)&&!menu&&!window.atlasReader.isOpen())close()
})
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&!window.atlasReader.isOpen()){
    if(menu){menu.remove();menu=null}else close()
  }
})
window.addEventListener('resize',()=>{
  cancelDetail()
  clearTimeout(resize)
  resize=setTimeout(()=>{
    if(window.atlasReader.isOpen())return
    menu?.remove();menu=null
    if(!pop.hidden){
      pop.style.left=Math.max(6,Math.min(pop.offsetLeft,innerWidth-pop.offsetWidth-6))+'px'
      pop.style.top=Math.max(6,Math.min(pop.offsetTop,innerHeight-pop.offsetHeight-6))+'px'
    }
    redraw()
  },120)
})
for(const event of ['workspace.changed','workspace.created','workspace.removed']){
  try{window.orca?.on?.(event,()=>{
    if(demo)return
    epoch++
    if(event!=='workspace.changed')refreshList=true
    clearTimeout(followTimer)
    followTimer=setTimeout(()=>sync(),180)
  })}catch{}
}
setInterval(()=>{if(dirty&&!document.hidden&&!busy&&!interacting())void sync()},1200)
setInterval(()=>{
  if(!demo&&!document.hidden&&!busy&&!interacting())reload()
},30000)
reload()
})()
