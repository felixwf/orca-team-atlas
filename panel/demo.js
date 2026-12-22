// Entirely fictional, disconnected data. Demo mode never calls the host.
window.makeAtlasDemo=()=>{
  const now=Date.now(),ago=min=>now-min*60000
  const projects=[
    {id:'north',name:'极光手账',agent:'star',members:['star','one','two','three','four','five','six'],owner:'one',state:'working',mode:'plan',percent:68,links:{}},
    {id:'bay',name:'云港展览',agent:'moon',members:['moon','four','two'],owner:'four',state:'idle',mode:'items',percent:100,links:{}}
  ]
  const people=[
    ['one','青岚','codex'],['two','Milo','claude','working'],['three','松果','deepseek'],
    ['four','Luna','kimi'],['five','一墨','antigravity','working'],['six','Nico','gemini'],
    ['star','项目 AI','codex','working','north'],['moon','项目 AI','kimi','idle','bay']
  ].map(([id,name,ai,state,project])=>({id,name,ai,state:state||'idle',project}))
  const steps=[['概念验证','one',100,20],['信息结构','four',100,20],['视觉原型','two',70,40],['体验测试','five',0,20],['导览页','four',100,1]]
  const tasks=steps.map(([name,actor,progress],i)=>({
    id:'task'+i,actor,project:i===4?'bay':'north',name,num:i+1,at:ago([162,98,4,8,40][i]),
    status:progress===100?'done':progress?'active':'planned',locations:i===2?['bay']:[],source:'evidence'
  }))
  const files=['日历原型.pdf','配色说明.md','交互草案.pdf','栏目结构.docx','概念说明.md'].map((name,i)=>{
    const task=tasks[[2,2,2,1,0][i]]
    return {id:'file'+i,name,progress:i===0?80:100,at:ago([4,5,72,98,162][i]),kind:name.split('.')[1],project:'north',actor:task.actor,task:task.id,revision:['v3','v3','v2','v1','v1'][i]}
  })
  for(const p of projects)p.stages=tasks.filter(t=>t.project===p.id).map(t=>{
    const [,actor,progress,weight]=steps[t.num-1]
    return {name:t.name,actor,progress,weight,state:t.status,task:t.id,files:files.filter(f=>f.task===t.id).map(f=>f.id)}
  })
  const events=[['star','one',183,8900],['one','four',143,1000],['four','three',102,18000],['three','one',89,3600],['one','two',66,4300],['two','six',38,0],['six','five',25,6200],['five','two',12,52000],['two','star',4,0],['moon','four',60,2600],['four','two',40,1800]].map(([from,to,min,tokens],i)=>({
    from,to,at:ago(min),project:i<9?'north':'bay',id:'event'+i,type:[3,8].includes(i)?'status':'handoff',
    task:[4,8].includes(i)?'task2':null,usage:tokens?{tokens,group:i+1}:null
  }))
  const totals=[['star',21400,69],['one',54000,195],['three',32800,37],['four',18700,21],['five',56200,210],['six',6200,null],['moon',2600,3],['four',1800,2]]
    .map(([actor,tokens,cents],i)=>({actor,project:i>5?'bay':'north',tokens,nanoUsd:cents===null?null:cents*1e7,pricedTokens:cents===null?0:tokens,turns:i+2}))
  return {projects,people,tasks,files,events,history:[],active:'north',flags:[],canNavigate:false,usage:{totals,available:true,missing:1,mixed:0},
    settings:{activity:true,turns:true,plans:true,files:true,usage:true,navigate:false}}
}
