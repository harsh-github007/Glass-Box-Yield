import { $, B, loadData, kpis, pct, pp, money, esc, chartDefaults, noChart, css } from '../common.js';

const d = await loadData();
const P = d.protocols;
const tb = B.billAPY(d.tbill3m.rate);
const core = B.buildBasket(P, B.DEFAULT_RULES, tb);
const coreW = Object.fromEntries(core.holdings.map(h => [h.id, h.weight]));
const scale = (w, k) => Object.fromEntries(Object.entries(w).map(([id, x]) => [id, x * k]));

const MODELS = [
  { id: 'careful', name: 'Careful', who: 'For a first step: only the two fully rated products, half in Treasury bills.',
    pf: B.modelPortfolio(P, { huma: 0.35, tori: 0.15 }, tb) },
  { id: 'core', name: 'Core basket', who: 'The Glass Box Dollar Basket as designed: eight products graded B or better.',
    pf: core },
  { id: 'reach', name: 'Yield-seeking', who: 'Three quarters core, plus two C-grade products. Shows what the last bit of yield costs in disclosure.',
    pf: B.modelPortfolio(P, { ...scale(coreW, 0.75), saturn: 0.125, axis: 0.125 }, tb) },
];

$('models').innerHTML = MODELS.map(m => {
  const pf = m.pf;
  const inc = B.projectIncome(10000, pf.yieldPct, 12).income;
  const list = [...pf.holdings].sort((a, b) => b.weight - a.weight)
    .map(h => `${esc(h.name.replace(/ \(.*\)/, ''))} ${pct(100 * h.weight, 0)}`).join(', ');
  return `<div class="card rule">
    <h3>${m.name}</h3>
    <p>${esc(m.who)}</p>
    <p class="big">${pct(pf.yieldPct, 2)}</p>
    <p style="margin-top:-4px">${pp(pf.spread)} over T-bills · about ${money(inc)} a year on $10,000</p>
    <dl class="terms" style="grid-template-columns:1fr auto;margin-top:12px">
      <dt>Disclosure score</dt><dd>${pf.disclosure.toFixed(2)} / 4</dd>
      <dt>In fully rated products</dt><dd>${pct(100 * pf.fullShare, 0)}</dd>
      <dt>Treasury-bill sleeve</dt><dd>${pct(100 * pf.cash, 0)}</dd>
      <dt>Largest single loss</dt><dd>${pct(100 * pf.largest, 0)}</dd>
    </dl>
    <p class="source">${list}, T-bills ${pct(100 * pf.cash, 0)}</p>
  </div>`;
}).join('');

// Calculator.
let model = 'core', chart = null;
const hasChart = chartDefaults();
if (!hasChart) noChart($('gChart'));
$('gModel').innerHTML = MODELS.map(m => `<button type="button" data-m="${m.id}" aria-pressed="${m.id === model}">${m.name}</button>`).join('');
$('gModel').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  model = b.dataset.m;
  $('gModel').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', x === b));
  calc();
});

function calc() {
  const amt = Math.max(0, Number($('gAmt').value) || 0);
  const months = Math.min(60, Math.max(1, Math.round(Number($('gMonths').value) || 12)));
  const pf = MODELS.find(m => m.id === model).pf;
  const p = B.projectIncome(amt, pf.yieldPct, months);
  const t = B.projectIncome(amt, tb, months);
  kpis($('gKpis'), [
    ['Value at the end', money(p.end), `after ${months} month${months > 1 ? 's' : ''}`],
    ['Income earned', money(p.income), `about ${money(p.monthly)} in the first month`],
    ['Extra over T-bills', money(p.income - t.income), `T-bills would earn ${money(t.income)}`],
  ]);
  if (!hasChart) return;
  const labels = Array.from({ length: months + 1 }, (_, i) => i);
  const line = y => labels.map(m => B.projectIncome(amt, y, m).end);
  if (chart) chart.destroy();
  chart = new Chart($('gChart'), {
    type: 'line',
    data: { labels, datasets: [
      { label: MODELS.find(m => m.id === model).name, data: line(pf.yieldPct), borderColor: css('--wine'), backgroundColor: css('--wine'), borderWidth: 2.5, pointRadius: 0 },
      { label: 'Treasury bills', data: line(tb), borderColor: css('--slate'), borderDash: [5, 4], borderWidth: 1.5, pointRadius: 0 },
    ] },
    options: {
      interaction: { mode: 'index', intersect: false },
      plugins: { legend: { display: true, position: 'top', align: 'start', labels: { boxWidth: 14, boxHeight: 2 } },
        tooltip: { callbacks: { title: c => `Month ${c[0].label}`, label: c => `${c.dataset.label}: ${money(c.raw)}` } } },
      scales: { x: { title: { display: true, text: 'Months' }, grid: { display: false } }, y: { ticks: { callback: v => '$' + Number(v).toLocaleString('en-US') } } },
    },
  });
}
['gAmt', 'gMonths'].forEach(id => $(id).addEventListener('input', calc));
calc();

const checks = [
  ['Is the grade current?', 'Full ratings expire after 7 days. An old or missing grade means you are reading an old picture.'],
  ['Are the counterparties named?', "Tori's grade is capped because the banks holding 82.7% of its backing are not named. Know who holds your money."],
  ['Can you get out, and how fast?', 'Check the stated exit time for each part of the reserves, and whether same-day liquidity has been shrinking.'],
  ['Do matured loans get repaid?', 'For credit products, look for repaid principal, not just paid coupons. Rolling notes can hide trouble.'],
  ['Is there a mandate?', 'Neither full report found a published list of allowed assets and limits. Without one, the strategy can change overnight.'],
  ['Is anything lent against its own token?', "Tori lends most of its on-chain leg against Tori tokens. That loop can unwind fast in a sell-off."],
];
$('checklist').innerHTML = checks.map(([h, t]) => `<li><b>${esc(h)}</b><span>${esc(t)}</span></li>`).join('');
