import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {turnLinks} from '../lib/turn-links.mjs'

const sid=n=>[8,4,4,4,12].map(len=>String(n).repeat(len)).join('-')
const message=(id,at,who=1)=>({
  from_handle:'orca_session_id:'+sid(who),id,created_at:new Date(at).toISOString(),
  get body(){ throw Error('Never inspect a message body') },
  get subject(){ throw Error('Never inspect a message subject') }
})

test('Group completed turns separately even with identical clocks; never read or emit chat content',async()=>{
  const rows=[message('right',170),message('left',101),message('left',101),message('second',215),
    message('other-a',102,2),message('other-b',103,2),message('third',220),
    message('singleton',160,3)]
  const out=await turnLinks(rows,async sessions=>{
    assert.deepEqual(sessions,[sid(1),sid(2)])
    return [[1,100,175,true],[0,200,220,true],[0,101,170,true]]
  })
  assert.deepEqual(out,[['left','right'],['second','third'],['other-a','other-b']])
})

test('A conflicting message id, ambiguous time, non-session sender, or unzoned timestamp cannot bridge two tasks',async()=>{
  const rows=[message('dup',140),message('dup',140,2),message('keep',150),message('valid',160),
    Object.assign(message('naive',170),{created_at:'1970-01-01T00:00:00.170'}),
    Object.assign(message('dispatch',170),{from_handle:'dispatch:'+sid(1)}),
    Object.assign(message('group',170),{from_handle:'orca_session_id:group-'+sid(1)}),
    Object.assign(message('invalid',170),{from_handle:'orca_session_id:../../ignore'})]
  const out=await turnLinks(rows,async ()=>[[0,100,190,true]])
  assert.deepEqual(out,[['keep','valid']])
  const groups=[message('a',101),message('b',110),message('c',121),message('d',125)]
  for(const windows of [
    [[0,100,120,true],[0,120,130,true]],
    [[0,100,120,true],[0,110,130,false]],
    [[0,100,null,false],[0,120,130,true]],
    [[0,100,130,false]],
    [[0,100,130,true],[0,105,108,true],[0,115,116,true]],
    [[0,100,Date.now()+100000,true]]
  ])assert.deepEqual(await turnLinks(groups,async()=>windows),[])
})

test('No projection from an oversized request, unreadable store, or damaged interval list',async()=>{
  const list=[message('a',101),message('b',115)]
  let reads=0
  const fail=()=>{reads++;throw Error('Reader failure')}
  assert.deepEqual(await turnLinks([],fail),[])
  assert.deepEqual(await turnLinks([...list,...Array(5000)],fail),[])
  assert.deepEqual(await turnLinks([list[0]],fail),[])
  assert.equal(reads,0)
  assert.deepEqual(await turnLinks(list,fail),[])
  assert.equal(reads,1)
  for(const rows of [null,[[1,100,130,true]],[[0,110,100,true]],[[0,0,130,true]],
    [[0,100,120,1]], [[0,100,120,true,'unexpected']],Array(20001).fill([0,100,120,true])])
    assert.deepEqual(await turnLinks(list,async()=>rows),[])
})

test('SQLite projection reads a fabricated local journal by ordinal, ignoring other sessions and item kinds',t=>{
  const py=process.platform==='darwin'?'/usr/bin/python3':'python3'
  if(spawnSync(py,['--version']).status!==0)return t.skip('Optional Python reader is unavailable')
  const home=mkdtempSync(join(tmpdir(),'atlas-links-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const opts={env:{HOME:home,PATH:process.env.PATH},encoding:'utf8',timeout:5000}
  const reader=fileURLToPath(new URL('../lib/turn_links.py',import.meta.url))
  const run=input=>{
    const r=spawnSync(py,['-ISB',reader],{...opts,input:JSON.stringify(input)})
    assert.equal(r.status,0);assert.equal(r.stderr,'')
    return JSON.parse(r.stdout)
  }
  assert.deepEqual(run([sid(1)]),[])
  const setup=spawnSync(py,['-ISB','-c',`
import sqlite3, json, sys
from pathlib import Path
root = Path.home() / 'Library/Application Support/orca'
root.mkdir(parents=True)
db = sqlite3.connect(root / 'agent-session-domain.db')
db.execute('create table journal_items(session_id,kind,payload_json)')
for i, k, state in [(0,'message','completed'),(0,'turn','completed'),(1,'turn','completed'),(2,'turn','running')]:
    payload = dict(body=dict(startedAt=i+200,completedAt=i+275,state=state,secret='private'))
    db.execute('insert into journal_items values (?,?,?)',(sys.argv[i+1],k,json.dumps(payload)))
db.commit()
db.close()
`,sid(1),sid(2),sid(3)],opts)
  assert.equal(setup.status,0)
  assert.deepEqual(run([sid(3),sid(1)]).sort((a,b)=>a[0]-b[0]),[[0,202,277,false],[1,200,275,true]])
  assert.deepEqual(run([sid(2),sid(2)]),[])
  assert.deepEqual(run(['bad-id']),[])
})
