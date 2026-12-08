// Rules for the Glass Box Dollar Basket. Pure functions, no DOM, so they can be tested.

export const GRADES = ['C', 'B', 'BB', 'BBB', 'A', 'AA', 'AAA'];

// Midpoint of each published band on the 0-4 composite scale.
export const BAND_MID = { AAA: 3.8, AA: 3.4, A: 2.95, BBB: 2.45, BB: 1.95, B: 1.45, C: 0.6 };

export const DEFAULT_RULES = {
  floor: 'B',          // lowest grade allowed (indicative grades use the bottom of their range)
  minTvl: 20,          // US$ millions
  cap: 0.20,           // largest weight in any one holding
  cash: 0.10,          // share kept in Treasury bills for withdrawals
  indicativeHaircut: 0.5, // indicative grades count at half weight
};

export const gradeRank = g => GRADES.indexOf(g);

/** Disclosure points: the published composite for a full rating, the band midpoint for an indicative one. */
export function points(p) {
  if (p.status === 'full' && Number.isFinite(p.composite)) return p.composite;
  return BAND_MID[p.gradeLow] ?? 0;
}

/** Why a protocol is in or out of the basket. Returns null if it qualifies. */
export function exclusionReason(p, rules = DEFAULT_RULES) {
  if (p.status === 'unrated' || !p.gradeLow) return 'No rating';
  if (gradeRank(p.gradeLow) < gradeRank(rules.floor)) return `Grade below ${rules.floor}`;
  if (!(p.tvl >= rules.minTvl)) return `Deposits under $${rules.minTvl}M`;
  if (!Number.isFinite(p.apy30)) return 'No published yield';
  return null;
}

export function score(p, rules = DEFAULT_RULES) {
  const conf = p.status === 'full' ? 1 : rules.indicativeHaircut;
  return points(p) * conf * Math.sqrt(p.tvl);
}

/** Spread `total` across scores in proportion, with no weight above `cap`; excess is redistributed. */
export function cappedWeights(scores, total, cap) {
  const n = scores.length;
  if (!n) return [];
  if (cap * n < total - 1e-12) cap = total / n; // cap cannot be met: fall back to equal weight
  const w = new Array(n).fill(0);
  const fixed = new Array(n).fill(false);
  let left = total;
  for (let iter = 0; iter < n + 1; iter++) {
    const free = scores.reduce((s, x, i) => s + (fixed[i] ? 0 : x), 0);
    let changed = false;
    for (let i = 0; i < n; i++) {
      if (fixed[i]) continue;
      w[i] = free > 0 ? left * scores[i] / free : 0;
    }
    for (let i = 0; i < n; i++) {
      if (!fixed[i] && w[i] > cap + 1e-12) { fixed[i] = true; w[i] = cap; left -= cap; changed = true; }
    }
    if (!changed) break;
  }
  return w;
}

/** Build the basket: holdings with weights, plus the Treasury-bill sleeve. */
export function buildBasket(protocols, rules = DEFAULT_RULES, tbill = 0) {
  const inBasket = protocols.filter(p => !exclusionReason(p, rules));
  const s = inBasket.map(p => score(p, rules));
  const w = cappedWeights(s, 1 - rules.cash, rules.cap);
  const holdings = inBasket
    .map((p, i) => ({ ...p, score: s[i], weight: w[i] }))
    .sort((a, b) => b.weight - a.weight);
  return summarise(holdings, rules.cash, tbill);
}

/** Portfolio figures for a set of holdings plus a cash sleeve. */
export function summarise(holdings, cash, tbill) {
  const yieldPct = holdings.reduce((s, h) => s + h.weight * h.apy30, 0) + cash * tbill;
  const disclosure = holdings.reduce((s, h) => s + h.weight * points(h), 0) / Math.max(1e-12, 1 - cash);
  const fullShare = holdings.filter(h => h.status === 'full').reduce((s, h) => s + h.weight, 0);
  const largest = holdings.reduce((m, h) => Math.max(m, h.weight), 0);
  const hhi = holdings.reduce((s, h) => s + h.weight ** 2, 0) + cash ** 2;
  return { holdings, cash, tbill, yieldPct, spread: yieldPct - tbill, disclosure, fullShare, largest, effectiveN: 1 / hhi };
}

/** A fixed-weight model portfolio. `weights` maps protocol id to weight; the rest is cash. */
export function modelPortfolio(protocols, weights, tbill) {
  const byId = Object.fromEntries(protocols.map(p => [p.id, p]));
  const holdings = Object.entries(weights).map(([id, weight]) => ({ ...byId[id], weight }));
  const cash = 1 - holdings.reduce((s, h) => s + h.weight, 0);
  return summarise(holdings, cash, tbill);
}

/** Income from an amount over a number of months at an annual yield (monthly compounding). */
export function projectIncome(amount, yieldPct, months = 12) {
  const r = yieldPct / 100 / 12;
  const end = amount * (1 + r) ** months;
  return { end, income: end - amount, monthly: amount * r };
}

/** Loss if one holding went to zero overnight, as a share of the basket. */
export const singleNameLoss = h => h.weight;
