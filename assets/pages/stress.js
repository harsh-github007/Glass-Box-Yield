import { $, B, pct, pp, kpis } from '../common.js';

let basket;
export function updateStress(next) {
  basket = next;
  const group = $('group');
  const selected = group.value;
  group.replaceChildren(new Option('No failure','none'), new Option('All indicative products','indicative'),
    new Option('All products','all'), ...basket.holdings.map(h=>new Option(h.name,h.id)));
  group.value = selected && [...group.options].some(o=>o.value===selected)
    ? selected : basket.holdings[0]?.id ?? 'none';
  render();
}

function render(){
  const group=$('group').value, recovery=+$('recovery').value/100;
  const cut=+$('cut').value, fee=+$('fee').value/100, withdrawal=+$('demand').value/100;
  const options={group,recovery,cut,fee,withdrawal};
  const r=B.stress(basket,options);
  for(const id of ['recovery','cut','fee','demand']){
    $(id+'Value').textContent=$(id).value+({cut:' pp',fee:' bp'}[id]||'%');
  }
  $('recovery').disabled=!r.affected;
  kpis($('shockStats'),[
    ['One-year net return',pct(r.net,2),pp(r.net-basket.tbill,2)+' vs. bills'],
    ['Principal loss',pct(r.loss,2),pct(100*r.affected)+' exposed'],
    ['Withdrawal gap',pct(100*r.gap,1),pct(basket.cash*100,1)+' in bills'],
    ['Break-even recovery',r.threshold===null?'—':r.threshold>1+1e-12?'Unreachable':pct(Math.max(0,100*r.threshold),1),'To match the bill rate']
  ]);
  const values=Array.from({length:101},(_,i)=>r.income-r.affected*(100-i)-fee);
  const w=Math.max(280,$('response').clientWidth), hi=Math.ceil(Math.max(basket.tbill,...values))+1;
  const lo=Math.floor(Math.min(0,...values))-1;
  const x=t=>51+(w-77)*t/100,y=v=>15+175*(hi-v)/(hi-lo);
  let svg='<svg role="img" aria-label="One-year net return versus recovery" viewBox="0 0 '+w+' 234">';
  for(let i=0;i<=4;i++){
    const v=lo+i*(hi-lo)/4;
    svg+='<path d="M51 '+y(v)+'H'+(w-26)+'" stroke="#d9e3e8"/><text x="44" y="'+(y(v)+4)+'" text-anchor="end">'+v.toFixed(1)+'%</text>';
    svg+='<text x="'+x(25*i)+'" y="218" text-anchor="middle">'+25*i+'%</text>';
  }
  svg+='<path stroke="#a16535" stroke-width="2" stroke-dasharray="5 4" d="M51 '+y(basket.tbill)+'H'+(w-26)+'"/>';
  svg+='<path stroke="#00776e" stroke-width="3" d="M51 '+y(values[0])+'L'+x(100)+' '+y(values[100])+'"/>';
  svg+='<path stroke="#56677b" stroke-dasharray="3 3" d="M'+x(recovery*100)+' 15V190"/>';
  $('response').innerHTML=svg+'<circle cx="'+x(recovery*100)+'" cy="'+y(r.net)+'" r="6" fill="#00776e" stroke="white" stroke-width="2"/></svg>';
  $('response').onclick=e=>{
    if(!r.affected)return;
    $('recovery').value=Math.round((e.clientX-$('response').getBoundingClientRect().left-51)*100/(w-77));
    render();
  };
  $('bridge').textContent='Income '+pct(r.income,2)+' − principal loss '+pct(r.loss,2)+' − fee '+pct(fee,2)+' = '+pct(r.net,2)+' net return.';
  $('download').onclick=()=>{
    const header=['id','weight','failed','income_pp','loss_pp','recovery_pct','yield_cut_pp','fee_bp','withdrawal_pct','gap_pct','basket_net_pct'];
    const rows=[...r.rows,{id:'treasury',weight:basket.cash,hit:false,income:basket.cash*basket.tbill,loss:0}];
    const csv=[header,...rows.map(h=>[h.id,h.weight,h.hit,h.income,h.loss,100*recovery,cut,fee*100,100*withdrawal,100*r.gap,r.net])];
    const link=document.createElement('a');
    link.href=URL.createObjectURL(new Blob([csv.map(row=>row.join(',')).join('\n')],{type:'text/csv'}));
    link.download='basket-stress.csv';link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  };
}
for(const id of ['group','recovery','cut','fee','demand']) $(id).oninput=render;
$('neutral').onclick=()=>{
  $('group').value='none';
  for(const id of ['cut','fee','demand'])$(id).value=0;
  $('recovery').value=60;
  render();
};
window.addEventListener('resize',()=>{if(basket)render()});
