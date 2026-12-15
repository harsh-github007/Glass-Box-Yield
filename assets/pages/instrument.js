import {updateStress} from './stress.js';
import { $, B, loadData, kpis, pct, pp, musd, chip, esc, chartDefaults, noChart, css, series } from '../common.js';

const d = await loadData();
const tb = B.billAPY(d.tbill3m.rate);
let chart = null;
const hasChart = chartDefaults();
if (!hasChart) noChart($('weightChart'));

function rules() {
  const num = (id, lo, hi) => Math.min(hi, Math.max(lo, Number($(id).value) || 0));
  return {
    floor: $('rFloor').value,
    minTvl: num('rTvl', 0, 1000),
    cap: num('rCap', 5, 100) / 100,
    cash: num('rCash', 0, 90) / 100,
    indicativeHaircut: num('rHair', 0, 100) / 100,
  };
}

function render() {
  const R = rules();
  for(const id of ['rTvl','rCap','rCash','rHair']){
    const input=$(id);
    if(input.value === '' || !input.validity.valid) {
      $('reserve').textContent='Check the allocation inputs. Results reflect the last valid rules.';
      return;
    }
  }
  const b = B.buildBasket(d.protocols, R, tb);
  const H = b.holdings;
  updateStress(b);
  $('reserve').textContent = b.cash > R.cash + 1e-9
    ? 'The holding limit leaves '+pct(100*(b.cash-R.cash),1)+' unallocated. The total Treasury allocation is '+pct(100*b.cash,1)+'.'
    : 'Treasury allocation: '+pct(100*b.cash,1)+'. The limit applies to each product.';
  const isDefault = JSON.stringify(R) === JSON.stringify(B.DEFAULT_RULES);

  kpis($('bKpis'), [
    ['Yield, 30-day average', pct(b.yieldPct, 2), `${pp(b.spread)} over Treasury bills (${tb.toFixed(2)}%)`],
    ['Holdings', H.length, `as spread out as ${b.effectiveN.toFixed(1)} equal holdings`],
    ['Disclosure score', H.length ? `${b.disclosure.toFixed(2)} / 4` : '–', `${pct(100 * b.fullShare, 0)} in fully rated products`],
    ['Largest single loss', pct(100 * b.largest, 0), 'if one holding went to zero'],
  ]);

  $('holdNote').textContent = H.length
    ? `${H.length} products receive weight under the rules${isDefault ? '' : ' you set'}. "Adds" is each holding's share of the basket yield.`
    : 'No product has a positive weight. The full allocation stays in Treasury bills.';
  $('holdTable').querySelector('tbody').innerHTML = H.map(h => `<tr>
    <td><a class="pname" href="${esc(h.dashboard)}" rel="noopener">${esc(h.name)}</a><span class="ptype">${esc([h.token, h.type].filter(Boolean).join(' · '))}</span></td>
    <td>${chip(h)}${h.status === 'full' ? '' : '<span class="tag">Ind.</span>'}</td>
    <td class="num"><b>${pct(100 * h.weight, 1)}</b></td>
    <td class="num">${pct(h.apy30, 2)}</td>
    <td class="num">${pct(h.weight * h.apy30, 2)}</td>
    <td>${esc(h.chain || '–')}</td></tr>`).join('');
  $('holdTable').querySelector('tfoot').innerHTML = `
    <tr style="font-weight:400"><td style="font-weight:400;border-top:1px solid var(--line)">Treasury-bill sleeve<span class="ptype">Model benchmark</span></td><td style="font-weight:400;border-top:1px solid var(--line)">–</td>
      <td class="num" style="border-top:1px solid var(--line)">${pct(100 * b.cash, 1)}</td><td class="num" style="font-weight:400;border-top:1px solid var(--line)">${pct(tb, 2)}</td><td class="num" style="border-top:1px solid var(--line)">${pct(b.cash * tb, 2)}</td><td style="border-top:1px solid var(--line)"></td></tr>
    <tr><td>Basket</td><td></td><td class="num">100.0%</td><td></td><td class="num">${pct(b.yieldPct, 2)}</td><td></td></tr>`;

  const def = B.buildBasket(d.protocols, B.DEFAULT_RULES, tb);
  $('ruleNote').querySelector('p').textContent = isDefault
    ? `These are the standard rules. Try "Lowest grade allowed: C" to see how much extra yield the black-box products add, and how far the disclosure score falls.`
    : `Against the standard basket: yield ${pp(b.yieldPct - def.yieldPct, 2)}, disclosure score ${(b.disclosure - def.disclosure >= 0 ? '+' : '−')}${Math.abs(b.disclosure - def.disclosure).toFixed(2)}, largest single loss ${pct(100 * b.largest, 0)} instead of ${pct(100 * def.largest, 0)}.`;

  if(!H.length) $('ruleNote').querySelector('p').textContent = 'The bill allocation has no protocol disclosure score.';
  if (hasChart) {
    const labels = [...H.map(h => h.name.replace(/ \(.*\)/, '')), 'T-bill sleeve'];
    const data = [...H.map(h => 100 * h.weight), 100 * b.cash];
    const col = series();
    const colors = [...H.map((h, i) => h.status === 'full' ? css('--wine') : col[1 + (i % 3)]), '#CBD5E1'];
    if (chart) chart.destroy();
    chart = new Chart($('weightChart'), {
      type: 'bar',
      data: { labels, datasets: [{ data, backgroundColor: colors, maxBarThickness: 26 }] },
      options: { indexAxis: 'y', scales: { x: { min: 0, ticks: { callback: v => v + '%' } }, y: { grid: { display: false } } },
        plugins: { tooltip: { callbacks: { label: c => `${c.raw.toFixed(1)}% of the basket` } } } },
    });
  }
}

['rFloor', 'rTvl', 'rCap', 'rCash', 'rHair'].forEach(id => $(id).addEventListener('input', render));
$('rReset').addEventListener('click', () => {
  $('rFloor').value = 'B'; $('rTvl').value = 20; $('rCap').value = 20; $('rCash').value = 10; $('rHair').value = 50; render();
});
render();

const b0 = B.buildBasket(d.protocols, B.DEFAULT_RULES, tb);
const terms = [
  ['Name', 'Glass Box Dollar Basket'],
  ['What it is', 'A rules-based basket of on-chain US-dollar yield products, chosen and weighted by published disclosure grades. A design to copy, not a fund for sale.'],
  ['Base currency', 'US dollar'],
  ['Universe', `The ${d.protocols.length} Proof of Solvency dashboards listed on Protocol Transparency Ratings`],
  ['Who gets in', 'Grade B or better (bottom of any indicative range), at least $20M deposited, and a published 30-day yield'],
  ['Weighting', 'Disclosure points × confidence × √deposits; indicative grades count at 50%'],
  ['Limits', 'No holding above 20%; 10% in Treasury bills for withdrawals'],
  ['Snapshot yield', `${pct(b0.yieldPct, 2)} (30-day average), ${pp(b0.spread)} over the 3-month Treasury bill`],
  ['Benchmark', `91-day bill roll, ${tb.toFixed(2)}% on ${d.tbill3m.date}`],
  ['Rebalancing', 'Monthly, or within a week when an exit rule triggers'],
  ['Withdrawals', 'Up to 10% from the sleeve at once; beyond that, as fast as the slowest holding allows (up to 90 days for some Huma legs)'],
  ['Fees', 'None assumed. Issuers take their own fees before the yields shown.'],
];
$('terms').innerHTML = terms.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');

const top2 = b0.holdings.slice(0, 2).map(h => h.name).join(' and ');
const risks = [
  ['Concentration', `${top2} make up ${pct(100 * (b0.holdings[0].weight + b0.holdings[1].weight), 0)} of the basket. If either failed, you would lose up to ${pct(100 * b0.largest, 0)} of the money.`],
  ['Grades are not safety', 'A good grade means the dashboard shows a lot, not that the assets are sound. Huma (grade A) has 24 matured notes carrying a default flag.'],
  ['Indicative grades are rough', `${pct(100 * (1 - b0.cash - b0.fullShare), 0)} of the basket sits in products graded only by a first screening in October. A full rating can land outside the range.`],
  ['Yields move', '30-day averages change week to week. Basis-trading yields can fall below Treasury bills, or turn negative, when funding rates drop.'],
  ['Slow exits', 'Several holdings take days to months to turn into cash. In a market-wide rush, several could slow down at once.'],
  ['Many chains, many keys', 'Holdings sit on Solana, Ethereum, BNB Chain and Plasma. Each chain, bridge and wallet adds its own risk of loss.'],
];
$('risks').innerHTML = risks.map(([h, t]) => `<div class="card"><h3>${esc(h)}</h3><p>${esc(t)}</p></div>`).join('');
