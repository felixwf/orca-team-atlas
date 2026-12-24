// A profile lives outside the release and every workspace. The frame cannot
// supply a filename, change the profile or execute an adapter.
import {constants} from 'node:fs'
import {lstat,open,realpath} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join,resolve} from 'node:path'

const directory=join(homedir(),'.orca','team-atlas')
const own=s=>s.uid===process.getuid()&&(s.mode&0o077)===0
function check(ok){if(!ok)throw Error('Invalid local profile')}
async function json(dir,name,limit){
  const path=join(dir,name)
  const parent=await lstat(dir)
  check(dir===resolve(dir)&&parent.isDirectory()&&own(parent)&&await realpath(dir)===dir)
  const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const before=await f.stat()
    check(before.isFile()&&own(before)&&before.nlink===1&&before.size>0&&before.size<=limit)
    const buf=Buffer.alloc(before.size+1)
    const {bytesRead}=await f.read(buf)
    check(bytesRead===before.size&&before.ctimeMs===(await f.stat()).ctimeMs&&await realpath(path)===path)
    const data=JSON.parse(buf.toString('utf8',0,bytesRead))
    check(data?.schema===1)
    return data
  }finally{await f.close()}
}
export async function readProfile(dir=directory){
  let p
  try{p=await json(dir,'profile.json',65536)}
  catch(e){if(e.code==='ENOENT')return null;throw e}
  if(p.enabled===false)return null
  check(p.enabled===true&&Object.hasOwn(p,'botIds'))
  if(p.botIds!==null){
    check(Array.isArray(p.botIds)&&p.botIds.length<=500&&p.botIds.every(s=>typeof s==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(s)))
    check(new Set(p.botIds).size===p.botIds.length)
  }
  check(p.defaults===undefined||p.defaults&&typeof p.defaults==='object'&&!Array.isArray(p.defaults))
  const defaults=Object.create(null)
  for(const [k,v] of Object.entries(p.defaults||{})){check(typeof v==='boolean');defaults[k]=v}
  return {botIds:p.botIds||null,defaults}
}
export async function readData(dir=directory){
  const data=await json(dir,'data.json',8*1024*1024)
  check(Array.isArray(data.artifacts)&&data.artifacts.length<=4096&&Array.isArray(data.plans)&&data.plans.length<=256)
  return data
}
