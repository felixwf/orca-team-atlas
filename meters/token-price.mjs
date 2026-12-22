// Standard API equivalent, not a subscription charge or an invoice.
// https://developers.openai.com/api/docs/pricing.md
// Integer nano-USD per token (USD per million × 1000): uncached, cached, output.
const rates=new Map([
  ['gpt-6.3-astra',[8000,400,40000]],
  ['gpt-6.2-astra',[8000,400,40000]],
  ['gpt-6.2-sol',  [2000,100,10000]],
  ['gpt-6.1-sol',  [2000,100,10000]],
  ['gpt-6.1-terra',[1000,50,5000]],
  ['gpt-6-luna',   [100,10,500]],
  ['gpt-6-astra',  [10000,1000,50000]],
  ['gpt-6-sol',    [2000,200,10000]],
  ['gpt-5.5',      [5000,500,30000]],
  ['gpt-5.6-sol',  [5000,500,30000]],
  ['gpt-5.4',      [2500,250,15000]],
  ['gpt-5.4-mini', [750,75,4500]],
  ['gpt-5.4-nano', [200,20,1250]]
])
const fixed=new Set(['gpt-5.4-mini','gpt-5.4-nano'])
const count=n=>Number.isSafeInteger(n)&&n>=0

// Public pay-as-you-go equivalents, 2026-12-22. Never use the Bot's current
// default to price a past request. -h is the Neon reasoning variant.
// https://www.kimi.ai/resources/kimi-k3-1-pro-pricing
// https://ai.google.dev/gemini-api/docs/pricing
// https://platform.claude.com/docs/en/about-claude/pricing
const nativeRates=new Map([
  ['kimi-code/k3.1-pro',['kimi',2000,200,10000]],
  ['kimi-code/k3.1-pro-highspeed',['kimi',4000,200,20000]],
  ['kimi-code/k3',['kimi',3000,300,15000]],
  ['gemini-4-hydrogen',['antigravity',1500,75,7500]],
  ['gemini-4-neon',['antigravity',3000,150,15000]],
  ['gemini-4-neon-h',['antigravity',3000,150,15000]],
  // Equivalent at standard input and cache-read rates. Extra write charges unknown.
  ['claude-opus-5-5-high',['antigravity',4000,200,20000]]
])
// https://api-docs.deepseek.com/quick_start/pricing/
// Peak periods are UTC. Each falls in the same calendar day in China.
// Official holiday periods (including weekdays off), weekends always off-peak.
const daysOff={
  2026:[[101,103],[215,223],[404,406],[501,505],[619,621],[925,927],[1001,1007]],
  2027:[[101,103],[205,213],[403,405],[501,505],[609,609],[915,915],[1001,1007]]
}
function deepSeekRate(row,turn){
  if(!count(turn.start)||!count(turn.end)||!count(row.at)||!count(row.endAt)||row.endAt<row.at||row.at<turn.start||row.endAt>turn.end)return
  const d=new Date(row.at),day=d.getUTCDay(),h=d.getUTCHours()
  const periods=daysOff[d.getUTCFullYear()]
  if(!periods)return
  const md=(d.getUTCMonth()+1)*100+d.getUTCDate()
  const peak=day>0&&day<6&&(h>=1&&h<4||h>=6&&h<10)&&!periods.some(([a,b])=>md>=a&&md<=b)
  if(['deepseek-v4-flash','deepseek-v4.1-flash','deepseek-flash'].includes(row.model))return peak?[300,6,1200]:[150,3,600]
  if(['deepseek-v4-pro','deepseek-pro'].includes(row.model))return peak?[1320,44,3960]:[660,22,1980]
}
function rateFor(turn,row){
  if(!row)return
  if(turn.provider==='dsh'||turn.provider==='deepseek')return deepSeekRate(row,turn)
  const native=nativeRates.get(row.model)
  if(native)return native[0]===turn.provider?native.slice(1):undefined
  if(turn.provider==null||turn.provider==='codex')return rates.get(row.model)
}
export function priceTurn(turn){
  if(!count(turn?.tokens)||!turn.tokens||!Array.isArray(turn.breakdown))return null
  let tokens=0,nanos=0
  for(const row of turn.breakdown){
    const rate=rateFor(turn,row)
    if(!rate)return null
    const {input,cached,output,maxInput}=row
    // Each row is a single request. A positive write lacks its cache duration.
    if(!count(input)||!count(cached)||!count(output)||cached>input||maxInput!==input||
        (!input&&!output)||('write' in row&&row.write!==0))return null
    const long=rates.has(row.model)&&input>272000&&!fixed.has(row.model)
    const [fresh,hit,out]=rate
    const prompt=(input-cached)*fresh+cached*hit
    nanos+=prompt*(long?2:1)+output*(long?out*1.5:out)
    tokens+=input+output
    if(!Number.isSafeInteger(nanos)||tokens>turn.tokens)return null
  }
  return tokens===turn.tokens?nanos:null
}

// The worker will only expose known public model identifiers. Do not match
// arbitrary strings by prefix: deployments can be named after private data.
export function publicModel(provider, model) {
  if (typeof model !== 'string') return null
  if (provider==='codex') return rates.has(model) ? model : null
  if (provider==='dsh'||provider==='deepseek')
    return ['deepseek-v4-flash','deepseek-v4.1-flash','deepseek-flash','deepseek-v4-pro','deepseek-pro'].includes(model) ? model : null
  if (provider==='kimi' && model==='kimi-code/kimi-for-coding') return 'kimi-for-coding'
  if (!provider || nativeRates.get(model)?.[0]!==provider) return null
  return model.replace(/^kimi-code\/k(?=\d)/,'kimi-k')
}
