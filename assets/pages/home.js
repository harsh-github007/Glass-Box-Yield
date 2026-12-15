import { $, B, loadData, kpis, pct, pp, musd, chartDefaults, noChart, css, esc } from '../common.js';

const d = await loadData();
const P = d.protocols;
const tb = B.billAPY(d.tbill3m.rate);
const basket = B.buildBasket(P, B.DEFAULT_RULES, tb);
const full = P.filter(p => p.status === 'full');
const ind = P.filter(p => p.status === 'indicative');
const totalTvl = P.reduce((s, p) => s + p.tvl, 0);

kpis($('kpis'), [
  ['Dashboards tracked', P.length, `${full.length} full ratings, ${ind.length} indicative, ${P.length - full.length - ind.length} not rated`],
  ['Deposits with a full rating', musd(full.reduce((s, p) => s + p.tvl, 0)), `of ${musd(totalTvl)} across all dashboards`],
  ['Basket yield, 30-day', pct(basket.yieldPct, 2), `${pp(basket.spread)} over Treasury bills`],
  ['3-month Treasury bill', pct(tb, 2), `91-day roll from DTB3, ${d.tbill3m.date}`],
]);

// Findings, computed from the data so they stay true if the data changes.
const byLow = g => P.filter(p => p.gradeLow === g);
const tvlC = byLow('C').reduce((s, p) => s + p.tvl, 0);
const avg = xs => xs.reduce((s, x) => s + x, 0) / xs.length;
const yB = avg(byLow('B').filter(p => Number.isFinite(p.apy30)).map(p => p.apy30));
const yC = avg(byLow('C').filter(p => Number.isFinite(p.apy30)).map(p => p.apy30));
const nYield = P.filter(p => Number.isFinite(p.apy30)).length;
const tori = P.find(p => p.id === 'tori');

const findings = [
  ['Almost nothing has a full rating', `Only ${full.length} of ${P.length} dashboards have been fully rated. The other grades are first screenings from late October, and can move once checked in full.`],
  ['A large share of money sits in black boxes', `${musd(tvlC)} of deposits, ${pct(100 * tvlC / totalTvl, 0)} of the total, is in products graded C at the bottom of their range: "black box" on the rater's scale.`],
  ['Less disclosure pays a little more', `C-grade products with a published yield average ${pct(yC)}, against ${pct(yB)} for B grades: about ${(yC - yB).toFixed(1)} points more for seeing much less. Only ${nYield} of ${P.length} products publish a yield at all.`],
  ['One missing item can cost a full grade', `Tori's score of ${tori.composite.toFixed(2)} sits in the A band, but because it does not name the banks holding 82.7% of its backing, the grade is capped at BBB.`],
];
$('findings').innerHTML = findings.map(([h, t]) => `<div class="card rule"><h3>${esc(h)}</h3><p>${esc(t)}</p></div>`).join('');

// Exhibit 1: yield against disclosure.
const canvas = $('homeScatter');
if (!chartDefaults()) noChart(canvas);
else {
  const inIds = new Set(basket.holdings.map(h => h.id));
  const pts = P.filter(p => Number.isFinite(p.apy30) && p.gradeLow).map(p => ({ x: B.points(p), y: p.apy30, name: p.name, grade: p.grade, inB: inIds.has(p.id) }));
  const wine = css('--wine');
  new Chart(canvas, {
    type: 'scatter',
    data: { datasets: [
      { data: pts, pointRadius: 7, pointHoverRadius: 9, borderWidth: 2, borderColor: wine,
        backgroundColor: pts.map(p => p.inB ? wine : '#fff') },
      { type: 'line', data: [{ x: 0, y: tb }, { x: 4, y: tb }], borderColor: css('--slate'), borderDash: [5, 4], borderWidth: 1.5, pointRadius: 0 },
    ] },
    options: {
      scales: {
        x: { min: 0, max: 3.4, title: { display: true, text: 'Disclosure points (0 = black box, 4 = fully provable)' }, grid: { color: css('--line') } },
        y: { min: 0, suggestedMax: 16, title: { display: true, text: '30-day yield, %' }, ticks: { callback: v => v + '%' } },
      },
      plugins: { tooltip: { filter: i => i.datasetIndex === 0, callbacks: { label: c => `${c.raw.name} (${c.raw.grade}): ${c.raw.y.toFixed(2)}%${c.raw.inB ? ', in basket' : ''}` } } },
    },
    plugins: [{ id: 'labels', afterDatasetsDraw(ch) {
      const { ctx } = ch; ctx.save(); ctx.font = `600 11px ${css('--sans')}`; ctx.fillStyle = css('--ink');
      // Label each dot to the right, or to the left if that spot is taken; skip if both are (the tooltip still names it).
      const placed = [];
      const free = r => placed.every(q => r.x + r.w < q.x || q.x + q.w < r.x || r.y + r.h < q.y || q.y + q.h < r.y);
      ch.getDatasetMeta(0).data.map((pt, i) => ({ pt, i })).sort((a, b) => pts[b.i].y - pts[a.i].y).forEach(({ pt, i }) => {
        const text = pts[i].name.split(' ')[0], w = ctx.measureText(text).width, h = 11;
        const right = { x: pt.x + 10, y: pt.y - 6, w, h }, left = { x: pt.x - 10 - w, y: pt.y - 6, w, h };
        const r = free(right) ? right : free(left) ? left : null;
        if (r) { placed.push(r); ctx.fillText(text, r.x, r.y + 10); }
      });
      ctx.fillStyle = css('--slate'); const y = ch.scales.y.getPixelForValue(tb); ctx.fillText(`T-bill ${tb.toFixed(2)}%`, ch.chartArea.right - 70, y - 6);
      ctx.restore();
    } }],
  });
}
