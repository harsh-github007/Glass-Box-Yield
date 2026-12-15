import { $, B, loadData, pct, pp, musd, date, chip, esc, chartDefaults, noChart, css } from '../common.js';

const d = await loadData();
const tb = B.billAPY(d.tbill3m.rate);
const basket = B.buildBasket(d.protocols, B.DEFAULT_RULES, tb);
const weight = Object.fromEntries(basket.holdings.map(h => [h.id, h.weight]));
const rows = d.protocols.map(p => ({ ...p, spread: Number.isFinite(p.apy30) ? p.apy30 - tb : null, reason: B.exclusionReason(p) }));

let sort = { k: 'tvl', dir: -1 };
const val = (p, k) => k === 'grade' ? (p.gradeLow ? B.gradeRank(p.gradeLow) : -1) : k === 'name' ? p.name.toLowerCase() : p[k] ?? (k === 'updated' ? '' : -Infinity);

function render() {
  const q = $('q').value.trim().toLowerCase();
  const st = $('fStatus').value, gr = $('fGrade').value, wy = $('fYield').checked;
  const list = rows.filter(p => (!q || p.name.toLowerCase().includes(q))
    && (!st || p.status === st) && (!gr || p.gradeLow === gr) && (!wy || Number.isFinite(p.apy30)))
    .sort((a, b) => { const x = val(a, sort.k), y = val(b, sort.k); return (x > y ? 1 : x < y ? -1 : 0) * sort.dir; });
  $('ratingsTable').querySelector('tbody').innerHTML = list.map(p => `
    <tr class="${p.reason ? 'out' : ''}">
      <td><a class="pname" href="${esc(p.dashboard)}" rel="noopener">${esc(p.name)}</a>${p.status === 'full' ? '<span class="tag full">Full rating</span>' : ''}<span class="ptype">${esc([p.token, p.type].filter(Boolean).join(' · ') || '—')}</span></td>
      <td>${chip(p)}</td>
      <td class="num">${Number.isFinite(p.composite) ? p.composite.toFixed(2) : '–'}</td>
      <td class="num">${musd(p.tvl)}</td>
      <td class="num">${Number.isFinite(p.apy30) ? `<span title="${esc(p.yieldSource)}">${pct(p.apy30, 2)}</span>` : '–'}</td>
      <td class="num ${p.spread > 0 ? 'up' : p.spread < 0 ? 'down' : ''}">${Number.isFinite(p.spread) ? pp(p.spread) : '–'}</td>
      <td>${date(p.updated)}</td>
      <td>${weight[p.id] ? `<b>Yes, ${pct(100 * weight[p.id], 1)}</b>` : `<span class="ptype">${esc(p.reason)}</span>`}</td>
    </tr>`).join('') || '<tr><td colspan="8">No dashboards match these filters.</td></tr>';
  $('ratingsNote').textContent = `Showing ${list.length} of ${rows.length}. Deposits are as of each grade's date for graded dashboards and the latest public reserves for the rest. "Over T-bill" is the 30-day yield minus the 3-month Treasury bill (${tb.toFixed(2)}%). Names link to each dashboard.`;
  document.querySelectorAll('#ratingsTable th[data-k]').forEach(th => {
    th.setAttribute('aria-sort', th.dataset.k === sort.k ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none');
    th.textContent = th.textContent.replace(/ [▲▼]$/, '') + (th.dataset.k === sort.k ? (sort.dir > 0 ? ' ▲' : ' ▼') : '');
  });
}

document.querySelectorAll('#ratingsTable th[data-k]').forEach(th => th.addEventListener('click', () => {
  sort = { k: th.dataset.k, dir: sort.k === th.dataset.k ? -sort.dir : (th.dataset.k === 'name' ? 1 : -1) };
  render();
}));
['q', 'fStatus', 'fGrade', 'fYield'].forEach(id => $(id).addEventListener('input', render));
render();

// Charts by grade (lower end of any range).
const grades = ['A', 'BBB', 'B', 'C'];
const tvlBy = grades.map(g => d.protocols.filter(p => p.gradeLow === g).reduce((s, p) => s + p.tvl, 0));
const unrated = d.protocols.filter(p => !p.gradeLow).reduce((s, p) => s + p.tvl, 0);
const yBy = grades.map(g => { const ys = d.protocols.filter(p => p.gradeLow === g && Number.isFinite(p.apy30)).map(p => p.apy30); return ys.length ? ys.reduce((s, x) => s + x, 0) / ys.length : null; });
const nBy = grades.map(g => d.protocols.filter(p => p.gradeLow === g && Number.isFinite(p.apy30)).length);
$('yieldGradeNote').textContent = `Simple average of products with a published yield (${grades.map((g, i) => `${g}: ${nBy[i]}`).join(', ')}). The dashed line is the 3-month Treasury bill.`;

if (!chartDefaults()) { noChart($('tvlByGrade')); noChart($('yieldByGrade')); }
else {
  const colors = ['#2F6B53', css('--steel'), css('--sand'), '#9AA3AF'];
  new Chart($('tvlByGrade'), {
    type: 'bar',
    data: { labels: [...grades, 'Not rated'], datasets: [{ data: [...tvlBy, unrated], backgroundColor: [...colors, '#D6DAE0'], borderRadius: 0, maxBarThickness: 56 }] },
    options: { scales: { x: { grid: { display: false } }, y: { ticks: { callback: v => '$' + v + 'M' } } },
      plugins: { tooltip: { callbacks: { label: c => musd(c.raw) } } } },
  });
  new Chart($('yieldByGrade'), {
    type: 'bar',
    data: { labels: grades, datasets: [
      { data: yBy, backgroundColor: colors, maxBarThickness: 56 },
      { type: 'line', data: grades.map(() => tb), borderColor: css('--slate'), borderDash: [5, 4], borderWidth: 1.5, pointRadius: 0 },
    ] },
    options: { scales: { x: { grid: { display: false } }, y: { min: 0, ticks: { callback: v => v + '%' } } },
      plugins: { tooltip: { callbacks: { label: c => c.datasetIndex ? `T-bill ${tb.toFixed(2)}%` : pct(c.raw, 2) } } } },
  });
}
