// Shared data loading, formatting and chart defaults for every page.
import * as B from './basket.js';

export { B };

export const $ = id => document.getElementById(id);

export async function loadData() {
  const [d, r] = await Promise.all([
    fetch('data/protocols.json').then(x => x.json()),
    fetch('data/reports.json').then(x => x.json()),
  ]);
  return { ...d, reports: r };
}

export const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export const pct = (v, d = 1) => Number.isFinite(v) ? `${v.toFixed(d)}%` : '–';
export const pp = (v, d = 1) => Number.isFinite(v) ? `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(d)} pts` : '–';
export const musd = v => !Number.isFinite(v) ? '–' : v >= 1000 ? `$${(v / 1000).toFixed(2)}B` : v >= 100 ? `$${v.toFixed(0)}M` : v >= 1 ? `$${v.toFixed(1)}M` : `$${(v * 1000).toFixed(0)}K`;
export const money = v => `$${Math.round(v).toLocaleString('en-US')}`;
export const date = iso => iso ? new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '–';
export const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Grade chip. Ranges such as "B–BB" take the colour of the lower grade. */
export function chip(p) {
  if (!p.grade) return '<span class="g g-none">Not rated</span>';
  const low = p.gradeLow || p.grade;
  const cls = low === 'A' || low === 'AA' || low === 'AAA' ? 'A' : low;
  return `<span class="g g-${cls}">${esc(p.grade)}</span>`;
}

export function kpis(el, items) {
  el.innerHTML = items.map(([k, v, s]) => `<div class="kpi"><dt>${k}</dt><dd>${v}</dd>${s ? `<small>${s}</small>` : ''}</div>`).join('');
}

export function chartDefaults() {
  if (!window.Chart) return false;
  const C = window.Chart;
  C.defaults.font.family = css('--sans');
  C.defaults.font.size = 12;
  C.defaults.color = css('--slate');
  C.defaults.borderColor = css('--line');
  C.defaults.plugins.legend.display = false;
  C.defaults.plugins.tooltip.backgroundColor = css('--ink');
  C.defaults.plugins.tooltip.padding = 10;
  C.defaults.plugins.tooltip.cornerRadius = 0;
  C.defaults.animation = false;
  C.defaults.maintainAspectRatio = false;
  return true;
}

export function noChart(canvas) {
  canvas.parentElement.innerHTML = '<p class="sub">The chart library did not load. The tables on this page show the same figures.</p>';
}

/** Palette for series, in order. */
export const series = () => [css('--wine'), css('--steel'), css('--sand'), css('--slate'), '#8E5A6B', '#6B8FA8', '#C7A877', '#94A3B8', '#B9A0A8'];
