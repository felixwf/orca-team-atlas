// Only the worker calls this module, after resolving a known artifact ID.
// The frame cannot supply either root or relative. No recursive file search.
import {constants} from 'node:fs'
import {open, realpath, stat} from 'node:fs/promises'
import {homedir, tmpdir} from 'node:os'
import {isAbsolute, normalize, resolve, extname, sep, parse, relative} from 'node:path'
import {execFile,spawn} from 'node:child_process'
import {matchingWorkspace,strip} from './local.mjs'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'

const helper=fileURLToPath(new URL('./preview.py',import.meta.url))
const shellFree=promisify(execFile)
const env={PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'}
const denied=()=>({ok:false,reason:'文件未授权、已移动或无法读取。'})
const unsafe=/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069:\\]/
const secret=/(?:credentials?|passw(?:or)?d|secrets?|private[._ -]?key|api[._ -]?key|access[._ -]?key|(?:auth|session|access|refresh|id)[._ -]?token|id_(?:dsa|ed25519|rsa|ecdsa)|keychain|(?:^|[._ -])(?:env|keys?|tokens?|auth|passwords?|secrets?|pem|p12|pfx|der|kdbx|jks|keystore|mobileprovision|ovpn|ssh|wallet|cookies?)(?=$|[._ -])|密[钥码]|凭证|口令|私钥|助记词|身份证|银行卡|薪酬|工资|个人信息)/iu
const textTypes=new Set(['txt','md','markdown','csv','tsv','json','jsonl','yaml','yml','toml','xml','css',
  'js','jsx','ts','tsx','mjs','cjs','py','c','h','cpp','hpp','rs','java','go','swift','dart','sql','log'])
const images=['png','jpg','jpeg','jfif','gif','webp','bmp','ico','avif','svg']
const media=['mp3','wav','m4a','aac','ogg','oga','flac','opus','mp4','m4v','mov','webm']
const nativeTypes=new Set(['pdf',...textTypes,...images,...media])
const quickTypes=new Set([...images,...media,'heic','heif','tiff','tif','pptx','xlsx','rtf','pages','keynote',
  'numbers','doc','ppt','xls','odt','ods','odp','epub','pdf','docx'])
const metadata=new Set([...nativeTypes,...quickTypes,'html','htm','zip','dmg'])
export const supportsQuickLook=kind=>process.platform==='darwin'&&quickTypes.has(kind)
const tooBig=()=>({ok:false,reason:'文件过大，无法预览。'})
const pageError=()=>({ok:false,reason:'页码超出范围。'})
const inUse=()=>({ok:false,reason:'文件已更改，请刷新后重试。'})
const same=(a,b)=>b.isFile()&&b.nlink===1n&&a.ino===b.ino&&a.dev===b.dev&&a.ctimeNs===b.ctimeNs&&a.size===b.size
export function safePart(part){
  const name=part.normalize('NFKC')
  return !!name&&name===name.trim()&&!name.startsWith('.')&&!name.endsWith('.')&&
    !name.includes('/')&&!unsafe.test(name)&&!secret.test(name)&&
    !/^(?:library|system|applications|node_modules|windows|appdata|program files|users|volumes|private|dev|etc|proc|sys|bin|boot|var|sbin|lost\+found|__macosx)$/i.test(name)
}
async function locate(root,relative){
  if(typeof root!=='string'||typeof relative!=='string'||relative.length>1024||root.length>2048||
      !isAbsolute(root)||root===parse(root).root||root!==resolve(root)||isAbsolute(relative)||
      !relative.split('/').every(safePart)||normalize(relative)!==relative||unsafe.test(root))return
  const raw=root.normalize('NFKC')
  if(raw.includes('/.')||raw.split('/').some(part=>secret.test(part)))return
  const home=await realpath(homedir()).catch(()=>resolve(homedir()))
  if(root===home||home.startsWith(root+sep)||root===resolve(homedir()))return
  const tmp=await realpath(tmpdir()).catch(()=>resolve(tmpdir()))
  if(root===tmp||root==='/private/tmp'||/\/(?:Applications|Library|System|AppData|Windows|node_modules)(?:\/|$)/i.test(raw))return
  if(!root.startsWith(tmp+sep)&&!root.startsWith('/private/tmp/')){
    if(/^\/(?:System|Applications|Library|private|usr|bin|opt|sbin|etc|var|dev|proc|sys|boot|tmp|run|root)(?:\/|$)/i.test(raw)||
       /^\/(?:Users|home|Volumes)(?:\/[^/]+)?$/i.test(raw))return
  }
  const kind=extname(relative).slice(1).toLowerCase()
  if(!metadata.has(kind))return
  const file=resolve(root,relative)
  if(!file.startsWith(root+sep)||await realpath(root)!==root||await realpath(file)!==file)return
  const info=await stat(file,{bigint:true})
  if(!info.isFile()||info.nlink!==1n||info.size>BigInt(Number.MAX_SAFE_INTEGER))return
  return {file,info,kind}
}

export async function inspectFile(root,relative){
  try{
    const row=await locate(root,relative)
    if(row)return {size:Number(row.info.size),modified:Number(row.info.mtimeNs/1000000n),kind:row.kind}
  }catch{}
  return null
}

async function render(bytes,kind,page){
  // System Python in isolated mode. Only the document bytes go through stdin.
  return new Promise(resolveResult=>{
    const child=execFile('/usr/bin/python3',['-ISB',helper,kind,String(page)],{
      cwd:'/',env,timeout:7500,killSignal:'SIGKILL',maxBuffer:850*1024,encoding:'utf8',shell:false
    },(err,stdout)=>{
      const fail={ok:false,reason:'文档受保护、格式不兼容或缺少本机预览组件。'}
      try{
        if(err)return resolveResult(fail)
        const data=JSON.parse(stdout)
        if(data.ok!==true||!Number.isSafeInteger(data.pages)||data.pages<1||data.pages>10000)return resolveResult(fail)
        if(page>data.pages)return resolveResult(pageError())
        if(kind==='pdf'&&typeof data.png==='string'&&/^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(data.png))
          return resolveResult({ok:true,kind,page,pages:data.pages,png:data.png})
        if(kind==='docx'&&typeof data.text==='string'&&data.text.length<=32000)
          return resolveResult({ok:true,kind,page,pages:data.pages,text:data.text})
      }catch{}
      resolveResult(fail)
    })
    child.stdin.on('error',()=>{})
    child.stdin.end(bytes)
  })
}
function textPage(bytes,kind,page){
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
  if(text.includes('\0'))return denied()
  const chars=Array.from(text.replace(/\r\n?/g,'\n').replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]/g,''))
  const pages=Math.max(1,Math.ceil(chars.length/16000))
  if(page>pages)return pageError()
  return {ok:true,kind,page,pages,text:chars.slice((page-1)*16000,page*16000).join('')}
}
let reading=0
export async function previewFile(root,relative,page=1,sourceOnly=false){
  if(!Number.isSafeInteger(page)||page<1||page>10000)return pageError()
  if(reading>=2)return {ok:false,reason:'正在读取其他文件，请稍后重试。'}
  reading++
  let fd
  try{
    const row=await locate(root,relative)
    if(!row)return denied()
    const {kind,file,info}=row
    const text=textTypes.has(kind)||sourceOnly&&['html','htm'].includes(kind)
    if(!text&&kind!=='pdf'&&kind!=='docx')return {ok:false,reason:'暂不支持此格式，请右键在 Finder 中显示。'}
    if(info.size>(text?2n:24n)*1024n*1024n)return tooBig()
    fd=await open(file,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW)
    const verify=async()=>same(info,await fd.stat({bigint:true}))&&await realpath(file)===file&&same(info,await stat(file,{bigint:true}))
    if(!await verify())return inUse()
    // Read no more than the checked size, even if the file grows concurrently.
    const bytes=Buffer.alloc(Number(info.size))
    let offset=0
    while(offset<bytes.length){
      const {bytesRead}=await fd.read(bytes,offset,bytes.length-offset,offset)
      if(!bytesRead)return inUse()
      offset+=bytesRead
    }
    if(!await verify())return inUse()
    return text?textPage(bytes,kind,page):await render(bytes,kind,page)
  }catch{return denied()}
  finally{if(fd)await fd.close().catch(()=>{});reading--}
}

// Use the system viewer, never launch the file's associated application.
function quickLook(path){
  if(process.platform!=='darwin')return false
  return new Promise(done=>{
    const child=spawn('/usr/bin/qlmanage',['-p',path],{cwd:'/',env,stdio:'ignore',shell:false})
    // qlmanage stays alive while the user views the window. Report immediate
    // startup errors without holding the panel request open until dismissal.
    let timer
    child.once('error',()=>{clearTimeout(timer);done(false)})
    child.once('exit',code=>{clearTimeout(timer);done(code===0)})
    child.once('spawn',()=>{
      child.unref()
      timer=setTimeout(()=>done(true),350)
    })
  })
}

export async function openArtifact(ref,{host,target,navigate,valid,quickOnly=false,quick=quickLook}){
  try{
    const row=await locate(ref.root,ref.relative)
    if(!row)return denied()
    const {file,info,kind}=row
    const live=async()=>await realpath(file)===file&&same(info,await stat(file,{bigint:true}))&&await valid()
    // An import can have its own root. Resolve against the original project,
    // never against the selected project or a directory inferred by name.
    if(quickOnly&&!quickTypes.has(kind))return denied()
    if(!quickOnly&&nativeTypes.has(kind)&&target?.path&&host?.has?.('editor.open')){
      const path=relative(target.path,file)
      const inner=await locate(target.path,path)
      if(inner?.file===file&&same(info,inner.info)){
        try{
          const workspaceId=await matchingWorkspace(host,target)
          if(workspaceId){
            const context=await host.call('workspace.readContext',{})
            const active=(!context?.hostId||context.hostId==='local')&&target.aliases.includes(strip(context?.workspaceId))
            const params={workspaceId}
            if(!await live())return inUse()
            const visible=active||navigate&&host.has('workspace.open')&&(await host.call('workspace.open',params))?.opened===true
            if(visible){
              if(!await live())return inUse()
              if((await host.call('editor.open',{workspaceId,path}))?.opened===true)return {ok:true,opened:'orca'}
            }
          }
        }catch{} // Older or unavailable hosts still have a local fallback.
      }
    }
    if(!await live())return inUse()
    if(!quickTypes.has(kind))return previewFile(ref.root,ref.relative,1,true)
    if(!quickOnly&&(kind==='pdf'||kind==='docx')){
      const result=await previewFile(ref.root,ref.relative)
      if(result.ok)return result
      if(!await live())return inUse()
    }
    if(await quick(file))return {ok:true,opened:'quicklook'}
    return {ok:false,reason:'无法启动快速查看，请右键在 Finder 中显示。'}
  }catch{return denied()}
}

export async function revealFile(root,relative){
  try{
    if(process.platform!=='darwin')return denied()
    const row=await locate(root,relative)
    if(!row||await realpath(row.file)!==row.file||!same(row.info,await stat(row.file,{bigint:true})))return denied()
    await shellFree('/usr/bin/open',['-R',row.file],{cwd:'/',env,shell:false,timeout:3500,maxBuffer:65536})
    return {ok:true}
  }catch{return denied()}
}
