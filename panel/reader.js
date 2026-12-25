;(()=>{
  'use strict'
  let file,trigger,page=1,pages=1,scale=100,serial=0,loading=false
  const element=(parent,tag,cls,text='')=>{
    const el=document.createElement(tag)
    if(cls)el.className=cls
    if(text)el.textContent=text
    parent.append(el)
    return el
  }
  const dialog=element(document.body,'dialog','atlas-reader')
  dialog.setAttribute('aria-label','本机文件预览')
  const button=(parent,text,label,fn)=>{
    const el=element(parent,'button','',text)
    el.type='button'
    el.title=label
    el.setAttribute('aria-label',label)
    el.addEventListener('click',fn)
    return el
  }
  const bar=element(dialog,'div','ar-title')
  const name=element(bar,'strong')
  const exit=button(bar,'×','关闭预览',close)
  const tools=element(dialog,'div','ar-tools')
  const prev=button(tools,'‹','上一页',()=>load(page-1))
  const count=element(tools,'span','ar-count')
  const next=button(tools,'›','下一页',()=>load(page+1))
  element(tools,'span','ar-apart').setAttribute('aria-hidden','true')
  const minus=button(tools,'−','缩小',()=>zoom(scale-20))
  const reset=button(tools,'100%','还原大小',()=>zoom(100))
  const plus=button(tools,'＋','放大',()=>zoom(scale+20))
  const hint=element(dialog,'div','ar-hint')
  hint.setAttribute('role','status')
  const view=element(dialog,'div','ar-view')
  view.tabIndex=0

  function close(){
    if(!file)return
    ++serial
    loading=false
    const visible=dialog.open
    if(visible)dialog.close()
    view.replaceChildren()
    file=null
    name.textContent=''
    name.removeAttribute('title')
    hint.textContent=''
    trigger?.removeAttribute('aria-busy')
    if(visible&&trigger?.isConnected)trigger.focus({preventScroll:true})
    trigger=null
  }
  function zoom(n){
    scale=Math.min(260,Math.max(60,n))
    reset.textContent=scale+'%'
    view.style.setProperty('--ar-scale',String(scale/100))
    minus.disabled=scale<=60
    plus.disabled=scale>=260
  }
  function controls(){
    prev.disabled=loading||page<=1
    next.disabled=loading||page>=pages
    count.textContent=page+' / '+pages
    view.setAttribute('aria-busy',String(loading))
  }
  function textDocument(data){
    const article=document.createElement('article')
    const text=String(data.text||'（无可提取正文）')
    if(data.kind==='md'||data.kind==='markdown'){
      // Only headings and fenced blocks are styled. All content remains text.
      let block=false
      for(const line of text.split('\n')){
        if(/^\s*\x60{3}/.test(line)){block=!block;continue}
        const heading=!block&&/^(#{1,4})\s+(.+)$/.exec(line)
        if(heading)element(article,'h'+heading[1].length,'',heading[2])
        else element(article,block?'code':'div','',line||'\u00a0')
      }
    }else article.textContent=text
    return article
  }
  async function bitmap(data){
    if(typeof data.png!=='string'||data.png.length>840000)throw Error()
    const bytes=Uint8Array.from(atob(data.png),ch=>ch.charCodeAt(0))
    const image=await createImageBitmap(new Blob([bytes],{type:'image/png'}))
    try{
      if(image.width*image.height>4000000)throw Error()
      const canvas=document.createElement('canvas')
      canvas.width=image.width
      canvas.height=image.height
      canvas.setAttribute('aria-label','页面图像')
      canvas.getContext('2d').drawImage(image,0,0)
      return canvas
    }finally{image.close()}
  }
  async function load(n,initial=false){
    if(!file||n<1||n>pages)return
    const version=++serial
    loading=true
    hint.textContent='正在读取本机文件…'
    controls()
    try{
      const params={id:file.id,page:n}
      if(initial){
        params.open=true
        if(file.quickLook)params.quickLook=true
      }
      const data=await window.orca.plugin.request('preview',params,{timeoutMs:15000})
      if(version!==serial)return
      if(initial&&data?.ok&&(data.opened==='orca'||data.opened==='quicklook'))return close()
      if(!data?.ok){hint.textContent=data?.reason||'此文件暂时无法预览。';return}
      const node=data.kind==='pdf'?await bitmap(data):textDocument(data)
      if(version!==serial)return
      view.replaceChildren(node)
      view.scrollTop=0
      view.scrollLeft=0
      page=n
      pages=data.pages
      hint.textContent=data.kind==='pdf'?'PDF · 静态页面':data.kind==='docx'?'Word · 仅正文，按长度分页':
        ['html','htm'].includes(data.kind)?'HTML · 仅显示源码':'文本 · 按长度分页，链接已停用'
    }catch{if(version===serial)hint.textContent='暂时无法读取文件，请稍后重试。'}
    finally{
      if(version===serial){
        loading=false
        trigger?.removeAttribute('aria-busy')
        controls()
        if(!dialog.open){dialog.showModal();exit.focus({preventScroll:true})}
      }
    }
  }
  function open(item,source,quickLook=false){
    if(!item?.id||loading||dialog.open)return
    file={id:item.id,quickLook}
    trigger=source
    trigger?.setAttribute('aria-busy','true')
    page=pages=1
    zoom(100)
    name.textContent=item.name||'文件预览'
    name.title=name.textContent
    view.replaceChildren()
    void load(1,true)
  }
  dialog.addEventListener('cancel',e=>{e.preventDefault();close()})
  dialog.addEventListener('keydown',e=>{
    e.stopPropagation()
    if(e.key==='Escape'){e.preventDefault();close()}
    if(!loading&&e.key==='ArrowLeft')void load(page-1)
    if(!loading&&e.key==='ArrowRight')void load(page+1)
  })
  for(const type of ['pointerdown','click','wheel'])dialog.addEventListener(type,e=>e.stopPropagation())
  window.atlasReader=Object.freeze({open,close,isOpen:()=>dialog.open||loading})
})()
