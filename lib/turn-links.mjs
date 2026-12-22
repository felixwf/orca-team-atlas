// Worker-only, opt-in evidence. A turn can contain unrelated handoffs: a
// caller must still reject conflicting project evidence before propagation.
import {execFile} from 'node:child_process'
import {homedir} from 'node:os'
import {fileURLToPath} from 'node:url'

const script=fileURLToPath(new URL('./turn_links.py',import.meta.url))
const sender=/^orca_session_id:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i
const validTime=t=>Number.isSafeInteger(t)&&t>0&&t<=8640000000000000
const maxMessages=4096, maxSessions=500, maxTurns=20000

function readTimes(sessions){
  if(process.platform!=='darwin')return []
  return new Promise(resolve=>{
    const child=execFile('/usr/bin/python3',['-ISB',script],{
      cwd:'/',env:{HOME:homedir(),PATH:'/usr/bin:/bin'},
      shell:false,timeout:3200,maxBuffer:2*1024*1024
    },(error,out)=>{
      if(error)return resolve([])
      try{resolve(JSON.parse(out))}catch{resolve([])}
    })
    child.stdin.on('error',()=>resolve([]))
    child.stdin.end(JSON.stringify(sessions))
  })
}

export async function turnLinks(messages,reader=readTimes){
  try{
    if(!Array.isArray(messages)||messages.length>maxMessages)return []
    const unique=new Map()
    for(const m of messages){
      const id=m?.id
      if(typeof id!=='string'||!/^[a-zA-Z0-9_.:-]{1,160}$/.test(id))continue
      const session=typeof m.from_handle==='string'&&sender.exec(m.from_handle)?.[1]
      const raw=m.created_at
      const at=typeof raw==='string'&&raw.length<=48&&/T.+(Z|[+-]\d\d:\d\d)$/.test(raw)?Date.parse(raw):raw
      // A message id observed with two senders or times is unusable.
      const previous=unique.get(id)
      if(!session||!validTime(at)||(unique.has(id)&&(previous?.session!==session||previous?.at!==at))){
        unique.set(id,null)
      }else unique.set(id,{session,at,id})
    }
    const grouped=new Map()
    for(const m of unique.values())if(m){
      if(!grouped.has(m.session))grouped.set(m.session,[])
      grouped.get(m.session).push(m)
    }
    const sessions=[...grouped].filter(([,rows])=>rows.length>1)
    if(!sessions.length||sessions.length>maxSessions)return []
    // Only session identifiers are sent to the isolated SQLite reader.
    // The only keys it can return are ordinals into this request.
    const rows=await reader(sessions.map(([key])=>key))
    if(!Array.isArray(rows)||rows.length>maxTurns)return []
    const bySession=sessions.map(()=>[])
    const now=Date.now()
    for(const row of rows){
      if(!Array.isArray(row)||row.length!==4)return []
      const [slot,start,end,complete]=row
      if(!Number.isSafeInteger(slot)||!bySession[slot]||!validTime(start)||
          !(end===null||(validTime(end)&&end>=start))||typeof complete!=='boolean')return []
      bySession[slot].push({start,end:end??Infinity,ok:complete&&end!==null&&end<=now})
    }
    const out=[]
    for(const [slot,turns] of bySession.entries()){
      const list=sessions[slot][1].sort((a,b)=>a.at-b.at)
      turns.sort((a,b)=>a.start-b.start)
      // Both endpoints are inclusive. An unfinished turn is also a blocker.
      let far=-1, cursor=0
      for(const [i,t] of turns.entries()){
        const overlaps=t.start<=far||turns[i+1]?.start<=t.end
        far=Math.max(far,t.end)
        if(!t.ok||overlaps)continue
        while(cursor<list.length&&list[cursor].at<t.start)cursor++
        const ids=[]
        while(cursor<list.length&&list[cursor].at<=t.end)ids.push(list[cursor++].id)
        if(ids.length>1)out.push(ids)
      }
    }
    return out
  }catch{return []}
}
