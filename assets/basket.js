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
  // Leave any amount above total product capacity in Treasury bills.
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
    .filter(h => h.weight > 0)
    .sort((a, b) => b.weight - a.weight);
  const unused = 1 - holdings.reduce((sum, h) => sum + h.weight, 0);
  return summarise(holdings, Math.max(rules.cash, unused), tbill);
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
  if (!Number.isFinite(tbill)) throw new RangeError('A finite bill yield is required');
  const byId = new Map(protocols.map(p => [p.id, p]));
  const holdings = [];
  for (const [id, weight] of Object.entries(weights)) {
    if (!Number.isFinite(weight) || weight < 0 || weight > 1) {
      throw new RangeError('A product weight must be a fraction from 0 to 1');
    }
    if (weight === 0) continue;
    const product = byId.get(id);
    if (!Number.isFinite(product?.apy30)) throw new RangeError('Missing product or yield for ' + id);
    holdings.push({ ...product, weight });
  }
  const invested = holdings.reduce((s, h) => s + h.weight, 0);
  if (invested > 1 + 1e-12) throw new RangeError('Total product weight exceeds 100%');
  // Absorb roundoff at full investment without creating a short bill position.
  if (invested > 1) for (const h of holdings) h.weight /= invested;
  return summarise(holdings, Math.max(0, 1 - invested), tbill);
}

/** Income from an amount over a number of months at an annual yield (monthly compounding). */
export function projectIncome(amount, yieldPct, months = 12) {
  const r = Math.expm1(Math.log1p(yieldPct / 100) / 12);
  const end = amount * (1 + r) ** months;
  return { end, income: end - amount, monthly: amount * r };
}

/** Loss if one holding went to zero overnight, as a share of the basket. */
export const singleNameLoss = h => h.weight;

// One-year illustration. Rates are percentages, recovery and withdrawals are fractions.
// A failed group stops earning immediately. Its recovery is available only at year end.
export function stress(basket, {group, recovery, cut, fee, withdrawal}) {
  if (![recovery, withdrawal].every(x => Number.isFinite(x) && x >= 0 && x <= 1)) {
    throw new RangeError('Recovery and withdrawal must be fractions from 0 to 1');
  }
  if (![cut, fee].every(x => Number.isFinite(x) && x >= 0)) {
    throw new RangeError('Yield cut and fee must be nonnegative percentage points');
  }
  // Fixed allocations can arrive in any order. Select only one product if weights tie.
  const largest = basket.holdings.find(h => h.weight === basket.largest);
  const exposed = h => group === 'all' || group === 'indicative' && h.status === 'indicative'
    || group === 'largest' && h === largest || group === h.id;
  const rows = basket.holdings.map(h => {
    const hit = exposed(h);
    const income = hit ? 0 : h.weight * Math.max(0, h.apy30 - cut);
    const loss = hit ? 100 * h.weight * (1 - recovery) : 0;
    return {id:h.id, weight:h.weight, hit, income, loss};
  });
  const loss = rows.reduce((s,h)=>s+h.loss,0);
  const income = rows.reduce((s,h)=>s+h.income,basket.cash*basket.tbill);
  const affected = rows.reduce((s,h)=>s+(h.hit?h.weight:0),0);
  const net = income - loss - fee;
  const threshold = affected ? 1-(income-fee-basket.tbill)/(100*affected) : null;
  return {rows, affected, income, loss, net, threshold, gap:Math.max(0,withdrawal-basket.cash)};
}

// A 91-day discount quote on a 360-day basis, rolled at the same price for a year.
export const billAPY = discount => 100*((1-discount/100*91/360)**(-365/91)-1);

// Deterministic common exposures are isolated from the probabilistic simulation.
export function linkedStress(weights,selected,recovery,buffer=.02){
  const exposure=weights.reduce((total,w,i)=>total+(selected.includes(i)?w:0),0);
  const loss=exposure*(1-recovery);
  return {exposure,loss,uncovered:Math.max(0,loss-buffer)};
}
