import { $, loadData, musd, chip, esc } from '../common.js';

const d = await loadData();
const R = d.reports;
const byId = Object.fromEntries(d.protocols.map(p => [p.id, p]));
const ids = ['huma', 'tori'];
const LEVEL = { crit: 'Critical', mat: 'Material', med: 'Medium', soft: 'Minor' };

$('reportCards').innerHTML = ids.map(id => {
  const r = R.reports[id], p = byId[id];
  return `<div class="card rule">
    <p class="kicker" style="margin-bottom:6px">${esc(p.type)} · ${musd(p.tvl)} deposits</p>
    <h2>${esc(r.title)} ${chip(p)}</h2>
    <p class="big">${r.composite.toFixed(2)} <span style="font-size:15px;color:var(--muted);font-family:var(--sans);font-weight:400">of 4.00, ${r.band} band</span></p>
    <p><b>Gate:</b> ${esc(r.gate)}</p>
    <p><b>Could change:</b> ${esc(r.alt)}</p>
    <p class="source">Captured ${esc(r.captured)}; expires ${esc(r.expires)}. <a href="${esc(p.report)}" rel="noopener">Full report</a> · <a href="${esc(p.dashboard)}" rel="noopener">Dashboard</a></p>
  </div>`;
}).join('');

const bar = (v, color) => v == null
  ? '<div class="track"><span>not scored</span></div>'
  : `<div class="track" title="${v} of 4"><i style="width:${(v / 4) * 100}%;background:${color}"></i><span>${v.toFixed(2)}</span></div>`;
$('dims').innerHTML = `<div class="dim" style="font-weight:600;color:var(--slate);font-size:12.5px"><span>Dimension (weight)</span><span>Huma PST</span><span>Tori trUSD</span></div>` +
  R.dimensions.map(([code, name, w, help]) => `<div class="dim">
    <span title="${esc(help)}"><b>${esc(name)}</b> <span style="color:var(--muted)">(${w}%)</span></span>
    ${bar(R.reports.huma.dims[code], 'var(--wine)')}
    ${bar(R.reports.tori.dims[code], 'var(--steel)')}
  </div>`).join('');

$('gapLists').innerHTML = ids.map(id => {
  const r = R.reports[id];
  return `<div><h2>What ${esc(r.title)} leaves out</h2>
    <p class="sub">The main gaps the rater found, most serious first.</p>
    <ul class="gaps">${r.gaps.map(([lvl, h, t]) => `<li class="${lvl === 'crit' ? 'crit' : lvl === 'mat' ? 'mat' : ''}"><b>${esc(h)} <span class="tag">${LEVEL[lvl]}</span></b><span>${esc(t)}</span></li>`).join('')}</ul>
  </div>`;
}).join('');
