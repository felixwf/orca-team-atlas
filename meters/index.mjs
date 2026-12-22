// Optional local-only adapter. The worker supplies confirmed references, never
// panel payloads. No transcripts, native identifiers, paths or subprocess errors
// are part of the public return value.
import {execFile} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {homedir} from 'node:os'
import {priceTurn, publicModel} from './token-price.mjs'

const readerPath = fileURLToPath(new URL('./token_meter.py', import.meta.url))
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const time = n => Number.isSafeInteger(n) && n > 0
const key = x => typeof x === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(x) && !uuid.test(x)
const valid = r => typeof r?.session === 'string' && uuid.test(r.session) && key(r.project) && key(r.actor)
const pair = r => JSON.stringify([r.project,r.actor])
const unavailable = () => ({totals:[], events:[], missing:0, mixed:0, available:false})
const supported = new Map([
  ['codex','codex'], ['antigravity','antigravity'], ['kimi','kimi'],
  ['dsh','deepseek'], ['deepseek','deepseek']
])

function readLocal(input) {
  if (process.platform !== 'darwin') return null
  return new Promise(resolve => {
    const child = execFile('/usr/bin/python3', ['-ISB',readerPath], {
      cwd: '/', env: {HOME:homedir(), PATH:'/usr/bin:/bin'},
      shell: false, timeout:8000, maxBuffer:6*1024*1024
    }, (error, output) => {
      if (error) return resolve(null)
      try {
        const rows = JSON.parse(output)
        if (!Array.isArray(rows) || rows.length>10000) return resolve(null)
        for (const row of rows) {
          if (!Number.isSafeInteger(row.slot) || !input.sessions[row.slot]) return resolve(null)
          row.session = input.sessions[row.slot]
        }
        resolve(rows)
      } catch { resolve(null) }
    })
    child.stdin.on('error', () => resolve(null))
    child.stdin.end(JSON.stringify(input))
  })
}

// Sessions is for dedicated project conversations only. A shared Bot chat
// needs a uniquely attributable outgoing event inside each billed turn.
export async function measure(scope, reader=readLocal) {
  const {sessions=[],marks=[]} = scope??{}
  if (!Array.isArray(sessions) || !Array.isArray(marks) || sessions.length>1000 || marks.length>20000)
    return unavailable()
  const owners = sessions.filter(valid)
  const evidence = marks.filter(m => valid(m) && key(m.id) && time(m.at))
  const ids = new Set([...owners,...evidence].map(r => r.session))
  if (!ids.size || ids.size>500) return unavailable()
  const until = Date.now()
  let turns
  try { turns = await reader({sessions:[...ids].sort(), since:0, until}) }
  catch { return unavailable() }
  if (!Array.isArray(turns) || turns.length>10000) return unavailable()
  const out = {totals:[], events:[], missing:sessions.length-owners.length+marks.length-evidence.length, mixed:0, available:true}
  const index = new Map(), groups = new Map()
  for (const t of turns) {
    if (!ids.has(t?.session) || !time(t.start) || t.start>until) continue
    if (!index.has(t.session)) index.set(t.session,[])
    index.get(t.session).push(t)
  }

  const claim = (t, source) => {
    if (typeof t.turn!=='string' || !t.turn) { out.missing++; return }
    const k = JSON.stringify([t.session,t.turn])
    if (!groups.has(k)) groups.set(k,{t,claims:new Map(),events:new Set(),ambiguous:false})
    const g = groups.get(k)
    if (g.t!==t && (g.t.start!==t.start || g.t.end!==t.end || g.t.tokens!==t.tokens ||
      g.t.provider!==t.provider || JSON.stringify(g.t.breakdown)!==JSON.stringify(t.breakdown))) g.ambiguous=true
    g.claims.set(pair(source),source)
    return g
  }

  for (const r of owners) {
    const list = index.get(r.session)
    if (!list) { out.missing++; continue }
    for (const t of list) claim(t,r)
  }
  const events = new Map()
  for (const m of evidence) {
    const candidates = index.get(m.session)?.filter(t => t.start<=m.at && (t.end==null || t.end>=m.at))
    if (candidates?.length!==1) { out.missing++; continue }
    const g = claim(candidates[0],m)
    if (!g) continue
    const other = events.get(m.id)
    if (other && other!==g) {
      // A reused event key cannot choose between two independent turns.
      other.ambiguous=true
      g.ambiguous=true
    }
    events.set(m.id,g)
    g.events.add(m.id)
  }

  const totals = new Map()
  let ordinal = 0
  for (const {t,claims,events,ambiguous} of groups.values()) {
    if (claims.size!==1) { out.mixed++; continue }
    const provider = supported.get(t.provider)
    if (ambiguous || !provider || !time(t.end) || t.end<t.start || t.end>until ||
        t.completed===false || !Number.isSafeInteger(t.tokens) || t.tokens<=0) {
      out.missing++
      continue
    }
    const [k, {project,actor}] = claims.entries().next().value
    if (!totals.has(k)) totals.set(k,{project,actor,tokens:0,nanoUsd:null,pricedTokens:0,
      turns:0,providers:new Set(),models:new Set()})
    const r = totals.get(k)
    const nanoUsd = priceTurn(t)
    r.tokens+=t.tokens
    r.turns++
    if (nanoUsd!==null) {
      r.nanoUsd=(r.nanoUsd??0)+nanoUsd
      r.pricedTokens+=t.tokens
    }
    if (!Number.isSafeInteger(r.tokens) || !Number.isSafeInteger(r.nanoUsd??0)) return unavailable()
    r.providers.add(provider)
    if (Array.isArray(t.breakdown)) for (const row of t.breakdown) {
      const model = publicModel(t.provider,row?.model)
      if (model) r.models.add(model)
    }
    const group = ++ordinal
    for (const id of events) out.events.push({id,tokens:t.tokens,nanoUsd,group})
  }
  out.totals = [...totals.values()].map(t => ({
    ...t,providers:[...t.providers].sort(),models:[...t.models].sort()
  }))
  return out
}
