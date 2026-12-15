import { B, $, kpis, pct, money, esc, chartDefaults } from '../common.js';

const percent=(x,d=2)=>pct(x*100,d);
const names=['Disclosure basket','Equal weight','Minimum variance','Maximum excess / risk','Minimum CVaR'];
const colors=['#006e68','#9a6127','#536bb3','#9d5786','#1e334c'];
let data,chart,chains;
const hasChart=chartDefaults();
const which=()=>data.cases[$('scenario').value];
const labels=()=>names.map((s,i)=>i===3&&!which().ratio?'Maximum mean':s);
const selected=()=>which().models[$('portfolio').selectedIndex];
const list=items=>items.map(([k,v])=>`<div><span>${k}</span><b>${v}</b></div>`).join('');
const pick=(label,i)=>`<button class="rowPick" data-i="${i}">${esc(label)}</button>`;
function table(id,head,rows,active=-1,onclick){
  $(id).innerHTML='<table><thead><tr>'+head.map((v,i)=>`<th class="${i?'num':''}">${v}</th>`).join('')+'</tr></thead><tbody>'+
    rows.map((row,i)=>`<tr class="${active===i?'chosen':''}">`+row.map((v,j)=>`<td class="${j?'num':''}">${v}</td>`).join('')+'</tr>').join('')+'</tbody></table>';
  $(id).querySelectorAll('button').forEach(b=>b.onclick=()=>onclick(+b.dataset.i));
}
function selectModel(i){$('portfolio').selectedIndex=i;render()}
function frontier(c,i){
  if(!hasChart)return;
  const xy=o=>({x:o.cvar*100,y:o.mean*100});
  const datasets=c.models.map((m,j)=>({label:labels()[j],data:[xy(m)],pointRadius:i===j?9:5,backgroundColor:colors[j],borderColor:'white',borderWidth:1.5}));
  datasets.push({label:'Frontier',data:c.frontier.map(xy),showLine:true,borderDash:[5,4],borderColor:'#8393a7',pointRadius:2});
  if(chart)chart.destroy();
  chart=new Chart($('frontier'),{type:'scatter',data:{datasets},options:{
    onClick:(_,points)=>{const j=points[0]?.datasetIndex;if(j<5)selectModel(j)},
    scales:{x:{title:{display:true,text:'95% CVaR · loss (%)'}},y:{title:{display:true,text:'Mean net return (%)'}}},
    plugins:{tooltip:{callbacks:{label:p=>`${p.dataset.label} · loss ${pct(p.raw.x,2)}, return ${pct(p.raw.y,2)}`}}}
  }});
}
function capital(){
  const c=which(),m=selected(),j=$('confidence').selectedIndex;
  const size=+$('size').value*1e6,cost=+$('cost').value*1000;
  $('costOut').textContent=money(cost);
  const rows=[['Proposed junior capital',.02],['Simulated principal loss quantile',m.buffers[j]],['Current bill allocation',.1],['Withdrawal demand quantile',c.liquidity[j]]];
  $('buffers').innerHTML=rows.map(([k,v])=>`<label>${k}<b>${percent(v)}</b></label><div><i style="width:${100*v}%"></i></div>`).join('');
  $('shortage').textContent=`Losses exceed the 2% buffer on ${percent(m.breach)} of paths. The mean uncovered loss is ${percent(m.excessLoss)} of deposits. Withdrawal requests exceed bills on ${percent(c.runProb)} of paths.`;
  const reserve=c.reserve[$('penalty').selectedIndex];
  $('optimal').textContent='At a 2% annual cost of extra reserves, the lowest modeled cost occurs at '+percent(reserve.level)+' in bills. Combined carry and shortfall cost is '+percent(reserve.objective,3)+' of deposits. This optimization uses the same simulated demand sample and keeps a 10% minimum.';
  const valid=$('size').validity.valid&&size>=1e6;
  $('capitalStats').hidden=!valid;
  if(!valid){$('economics').textContent='Use whole millions from 1 to 1,000.';return}
  $('economics').textContent=`The 0.50% fee produces ${money(size*.005)} per year. Operating break-even requires ${money(cost/.005)} in deposits. The proposal sets a $5M launch cap.`;
  kpis($('capitalStats'),[
    ['Junior capital target',money(m.buffers[j]*size),'At selected coverage'],
    ['Additional capital',money(Math.max(0,m.buffers[j]-.02)*size),'Above the proposed 2%'],
    ['Liquidity gap at target',money(Math.max(0,c.liquidity[j]-.10)*size),'Beyond the 10% sleeve'],
    ['Operating balance',(size*.005<cost?'−':'')+money(Math.abs(size*.005-cost)),'Before launch and capital costs']
  ]);
}
function render(){
  const c=which(),m=selected(),i=$('portfolio').selectedIndex,p=c.params;
  $('portfolio').options[3].text=labels()[3];
  $('intro').textContent=`${labels()[i]} · 100,000 independent evaluation paths · 10% Treasury bills · 0.50% annual fee. Conditional simulations, not forecasts.`;
  kpis($('summary'),[
    ['Mean net return',percent(m.mean),`${percent(data.bill)} bill benchmark`],
    ['Worst 5% mean loss',percent(m.cvar),'95% conditional value at risk'],
    ['Principal loss',percent(m.expectedLoss),'Mean across all paths'],
    ['Multiple defaults',percent(c.joint),'Two or more of eight products']
  ]);
  $('quantiles').innerHTML=list([['1st',1],['5th',2],['25th',4],['Median',5],['75th',6],['95th',8]].map(([k,j])=>[k,percent(m.curve[j])]));
  $('sampling').textContent=`Mean standard error ${percent(m.se,3)}. Sampling error excludes uncertainty in the assumptions.`;
  frontier(c,i);
  table('comparison',['Portfolio','Mean net','Volatility','VaR 95%','CVaR 95%','Below bills'],c.models.map((o,j)=>[
    `<span style="color:${colors[j]}">●</span> `+pick(labels()[j],j),...[o.mean,o.vol,o.var,o.cvar,o.under].map(v=>percent(v))]),i,selectModel);
  $('comparisonNote').textContent='Weights use 4,096 training paths. All results use separate evaluation draws from the same assumptions. '+(c.ratio?'':'No portfolio has positive training excess return. Maximum mean replaces the ratio objective.');
  $('inputs').textContent=`Assumed asset coverage ${p.coverage??1.18}×, asset drift 2.5%, volatility 9.5%, structural default probability ${percent(c.pd)}, recovery ${percent(p.recovery??.6)}, t-copula correlation ${p.rho??.3}, 5 degrees of freedom. Shared depeg probability ${percent(p.depeg??.025)}, annual yield cut ${100*(p.cut??0)} percentage points, base withdrawals ${percent(p.run??.12)}.`;
  table('attribution',['Holding','Weight','Snapshot APY','Sim. default','Principal loss¹','Mean return¹','Tail contribution'],data.assets.map((a,j)=>[
    esc(a.name),...[m.weights[j],a.apy,c.default[j],c.loss[j],c.assetMean[j],m.contribution[j]].map(v=>percent(v))]));
  $('reconcile').textContent=`¹ Product rates before weights and fees. Products contribute ${percent(m.contribution.reduce((s,x)=>s+x,0))} to tail loss. Add 0.50% in fees and subtract ${percent(.1*data.bill)} in bill income to get ${percent(m.cvar)}.`;
  capital();linked();
}
function evidence(i=1){
  const a=data.assets[i];
  table('coverageTable',['Series','Days','Snapshot','Last 30 quotes','APY SD¹','TVL drawdown'],data.assets.map((r,j)=>[
    pick(r.name,j),r.count,percent(r.apy),r.count?percent(r.mean30):'—',percent(r.scale)+(r.count?'':' proxy'),r.count?percent(r.drawdown):'—']),i,evidence);
  $('seriesTitle').textContent=a.name+' · Daily quoted APY';
  $('trend').innerHTML='No matched daily pool history. The model uses the median APY deviation of the seven other pools.';
  if(a.count){
    const y=a.history,lo=Math.min(...y),hi=Math.max(...y);
    const points=y.map((v,k)=>[10+480*k/(y.length-1),155-(v-lo)*130/(hi-lo||1)].join(',')).join(' ');
    $('trend').innerHTML=`<svg viewBox="0 0 500 172" role="img" aria-label="Daily APY over the last ${y.length} quotes"><polyline points="${points}" stroke="#00776e" fill="none" stroke-width="2.5"/></svg>
    <p>${y.length} observations through ${a.end} · Range ${percent(lo)} to ${percent(hi)}</p><a href="https://yields.llama.fi/chart/${a.pool}">Pool source ↗</a>`;
  }
  $('extreme').textContent=a.pot?`A generalized Pareto fit uses ${a.exceedances} daily declines above ${percent(a.pot.threshold)}. The estimated 99th percentile decline is ${percent(a.pot.q99)}. This is an exploratory estimate from one pool.`:'No fit. The model needs at least 30 exceedances above a positive 90th percentile threshold.';
}
function posterior(){
  const n=+$('audits').value;
  $('passes').max=n;$('passes').disabled=!n;
  const k=+$('passes').value;
  $('passesOut').textContent=k;
  const a=data.audits.find(r=>r.n===n&&r.k===k);
  $('posterior').textContent=`Beta(${1+k}, ${1+n-k}) · ${n?'Posterior':'Prior'} mean ${percent(a.mean)}. Central 95% interval ${percent(a.bounds[0])} to ${percent(a.bounds[1])}.`;
}
function sensitivity(){
  const c=+$('coverage').value/100,s=+$('sigma').value/100,r=+$('recover').value/100;
  $('coverageOut').textContent=c.toFixed(2)+'×';$('sigmaOut').textContent=percent(s,1);$('returnOut').textContent=percent(r,0);
  const z=(Math.log(c)+.025-s*s/2)/s,x=Math.abs(z),k=1/(1+.2316419*x);
  const tail=Math.exp(-x*x/2)/Math.sqrt(2*Math.PI)*k*(.319381530+k*(-.356563782+k*(1.781477937+k*(-1.821255978+k*1.330274429))));
  const pd=z>=0?tail:1-tail;
  $('structural').innerHTML=list([['Distance to default',z.toFixed(2)+' σ'],['One-year default probability',percent(pd)],['Default loss per dollar exposed',percent(pd*(1-r))]]);
}
function linked(){
  const event=$('event').value;
  const failure=event==='Shared custodian failure';
  $('groupRisk').hidden=!failure;
  const ids=data.assets.map((a,i)=>i).filter(i=>failure ? $('links').children[i].querySelector('input').checked :
    chains[data.assets[i].id].split(', ').includes(event.replace(' outage','')));
  const r=B.linkedStress(selected().weights,ids,.6);
  $('eventResult').textContent=failure?
    'Shared exposure '+percent(r.exposure)+' · Principal loss '+percent(r.loss)+' · Loss beyond the 2% buffer '+percent(r.uncovered)+'.':
    'Potentially blocked: '+percent(r.exposure)+' of the portfolio. This test assumes independent access to the bill sleeve.';
}
function save(){
  const c=which();
  const rows=[['scenario','portfolio','net_mean','sd','var95','cvar95','capital95','capital99','capital999','liquidity95','liquidity99','liquidity999',...data.assets.map(a=>a.id),'bills'],
    ...c.models.map((m,i)=>[$('scenario').value,labels()[i],m.mean,m.vol,m.var,m.cvar,...m.buffers,...c.liquidity,...m.weights,.1])];
  const link=document.createElement('a');link.download='glass-box-scenarios.csv';
  link.href=URL.createObjectURL(new Blob([rows.map(r=>r.join(',')).join('\n')],{type:'text/csv'}));
  link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000);
}
try{
  data=await (await fetch('data/scenarios.json')).json();
  const snapshot=await (await fetch('data/protocols.json')).json();
  chains=Object.fromEntries(snapshot.protocols.map(p=>[p.id,p.chain]));
  $('links').innerHTML=data.assets.map((a,i)=>'<label><input type="checkbox" '+(i<2?'checked':'')+'> '+esc(a.name)+'</label>').join('');
  $('links').onchange=$('event').onchange=linked;
  for(const name of Object.keys(data.cases))$('scenario').add(new Option(name,name));
  for(const name of names)$('portfolio').add(new Option(name));
  for(const id of ['scenario','portfolio','save'])$(id).disabled=false;
  $('scenario').onchange=$('portfolio').onchange=render;
  $('save').onclick=save;
  for(const id of ['size','confidence','cost','penalty'])$(id).oninput=capital;
  for(const id of ['coverage','sigma','recover'])$(id).oninput=sensitivity;
  $('audits').onchange=$('passes').oninput=posterior;
  table('walk',['Product','Windows','Trailing mean','Persistence'],data.assets.filter(a=>a.validation).map(a=>[esc(a.name),a.windows,...a.validation.map(v=>(100*v).toFixed(3)+' pp')]));
  render();sensitivity();posterior();evidence();
  if(['#capital','#credit','#evidence'].includes(location.hash))$(location.hash.slice(1)).scrollIntoView();
}catch(error){$('intro').textContent='Unable to load the scenario report. Check data/scenarios.json.';console.error(error)}
