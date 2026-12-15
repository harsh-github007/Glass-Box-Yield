import { $, B, loadData, kpis, pct, pp, esc, chartDefaults, noChart, css } from '../common.js';

const d = await loadData();
const R = d.reports;
const tb = B.billAPY(d.tbill3m.rate);
const basket = B.buildBasket(d.protocols, B.DEFAULT_RULES, tb);

// Design targets for the vault's own dashboard, one per dimension (0-4).
const TARGET = { D1: 4, D2: 3.5, D3: 3.5, D4: 3.5, D5: 4, D6: 3.5, D7: 3, D8: 4, D9: 3.5 };
const MGMT_FEE = 0.5;   // % a year
const BUFFER = 2;       // first-loss share, % of deposits

const composite = dims => {
  let s = 0, w = 0;
  for (const [code, , weight] of R.dimensions) if (dims[code] != null) { s += dims[code] * weight; w += weight; }
  return s / w;
};
const band = c => c >= 3.6 ? 'AAA' : c >= 3.2 ? 'AA' : c >= 2.7 ? 'A' : c >= 2.2 ? 'BBB' : c >= 1.7 ? 'BB' : c >= 1.2 ? 'B' : 'C';
const target = composite(TARGET);
const net = basket.yieldPct - MGMT_FEE;
// Guarded launch: only the two fully rated holdings plus Treasury bills.
const LAUNCH = { Huma: 0.2, Tori: 0.2 };
const apyOf = n => d.protocols.find(p => p.name.startsWith(n)).apy30;
const launchGross = Object.entries(LAUNCH).reduce((s, [n, w]) => s + w * apyOf(n), 0)
  + (1 - Object.values(LAUNCH).reduce((a, b) => a + b, 0)) * tb;
const launchNet = launchGross - MGMT_FEE;

kpis($('pKpis'), [
  ['Target score', `${target.toFixed(2)} / 4`, `${band(target)} band; Huma scores ${R.reports.huma.composite.toFixed(2)}`],
  ['Yield after fees, at launch', pct(launchNet, 2), `20% Huma, 20% Tori, 60% T-bills; full basket ${pct(net, 2)}`],
  ['First-loss buffer', `${BUFFER}%`, "of deposits, held by the manager; Tori's is 0.09%"],
  ['Same-day liquidity', '≥10%', 'held in Treasury bills, checked on-chain'],
]);

const FIXES = [
  ['Counterparties named only as classes', 'Tori (82.7% of backing)', 'Every leg names its custodian or borrower, or publishes a count with top-1 and top-10 shares. From the vault’s first anniversary, legs that do not are capped at 5%; until then they are flagged on the dashboard.', 'Holdings'],
  ['Borrowers behind most reserves are anonymous', 'Huma (81.09% of reserves)', 'Same rule: after the first year, a holding whose issuer does not name its obligors is held at no more than 5% until it does.', 'Credit'],
  ['No investment mandate', 'Huma and Tori', 'The mandate is code: allowed tokens, venues and per-venue caps, enforced by the contract. Changes wait 7 days in a public timelock.', 'Controls'],
  ['No volatility or drawdown series', 'Huma and Tori', 'Hourly value per share, with 30-day volatility and maximum drawdown for the vault and every leg.', 'Holdings'],
  ['Liquidity labels overstate what can leave', 'Tori ("same day" covers 20%)', 'A liquidity ladder computed on-chain: share redeemable same day, in 7, 30 and 90 days. No labels, only measured figures.', 'Liquidity'],
  ['No bound on loss at the exit horizon', 'Huma', 'Each leg states its expected discount if sold within its exit time, and the dashboard shows a stressed ratio beside the plain one.', 'Valuation'],
  ['Matured notes roll without saying so', 'Huma (31 notes, $170.0M)', 'A maturity ledger: every matured claim is marked repaid, rolled, extended or defaulted, with the transaction.', 'Credit'],
  ['Lending against its own token', 'Tori (93.2% of the on-chain leg)', 'Banned in the mandate: no lending against gbUSD or against any holding’s own token.', 'Liquidity'],
  ['Unsigned, issuer-hosted confirmations', 'Huma', 'Balances off-chain come only as signed statements sent directly by the custodian, plus a quarterly independent assurance report.', 'Source integrity'],
  ['Money in transit not shown', 'Huma and Tori', 'A required "in transit" row for any transfer between legs, with both addresses.', 'Holdings'],
  ['Unlisted wallets in the flow of funds', 'Tori', 'Every vault-controlled address is listed; a transfer to an unlisted address fails.', 'Controls'],
  ['Thin first-loss buffer', 'Tori (0.09% of supply)', `The manager holds ${BUFFER}% of deposits in a junior share that absorbs losses first.`, 'Liabilities'],
  ['Upgrade authority and timelock not stated', 'Huma and Tori', 'Every key, signer threshold, timelock address and delay published, and confirmed by the auditors.', 'Controls'],
];
$('fixTable').querySelector('tbody').innerHTML = FIXES.map(([g, w, r, dim]) => `<tr>
  <td class="pname">${esc(g)}</td><td>${esc(w)}</td><td>${esc(r)}</td><td><span class="tag" style="margin:0">${esc(dim)}</span></td></tr>`).join('');

// Self-rating of the prototype contract as written today (author's reading of the method).
const TODAY = { D1: 2.75, D2: 2.25, D3: 2, D4: 2.5, D5: 2, D6: 2.75, D7: 2, D8: 3.5, D9: 2 };
const bShare = basket.holdings.filter(h => h.gradeLow === 'B').reduce((s, h) => s + h.weight, 0);
const WHY = {
  D1: 'Every holding, cap and transfer is on-chain. But much of the vault sits in holdings whose own backing is only indicatively rated.',
  D2: 'One key reports holding values. Rises are limited to 20% a year, but there is no independent second price and no stressed value.',
  D3: 'USDC sent to a holding goes to the issuer; nothing on-chain proves the vault still owns the position.',
  D4: 'Money in and out is provable from events; holding values rest on the value feed’s word.',
  D5: 'The 2% first-loss buffer is now in the prototype code: losses hit the manager’s capital first. It is not deployed, so it is not proven yet.',
  D6: 'A 10% reserve floor, a withdrawal queue paid before new investments, and a minimum-payout guard. Exit times of most holdings are unknown.',
  D7: `${basket.holdings.length} issuers, the largest at ${pct(basket.largest * 100, 0)}, and ${pct(bShare * 100, 0)} of the vault in B-grade holdings.`,
  D8: 'The contract refuses deposits and withdrawals when values are out of date.',
  D9: 'Separate manager, guardian and value-feed keys, a timelock of at least a day. But it is unaudited, upgradeable, and every key is a single signer.',
};
const today = composite(TODAY);
const fmt = v => v == null ? '–' : v.toFixed(2);
kpis($('selfKpis'), [
  ['Prototype today', `${today.toFixed(2)} / 4`, `${band(today)} band`],
  ['Design target', `${target.toFixed(2)} / 4`, `${band(target)} band`],
  ['Huma PST, rated', `${R.reports.huma.composite.toFixed(2)} / 4`, R.reports.huma.grade],
  ['Gate that would apply', 'BBB cap', 'Unaudited contract counts as a critical omission'],
]);
$('selfTable').querySelector('tbody').innerHTML = R.dimensions.map(([c, name, w]) => `<tr>
  <td class="pname">${esc(name)}</td><td class="num">${w}</td><td class="num">${fmt(R.reports.huma.dims[c])}</td><td class="num">${fmt(R.reports.tori.dims[c])}</td>
  <td class="num"><b>${fmt(TODAY[c])}</b></td><td class="num">${fmt(TARGET[c])}</td><td style="min-width:260px"><span class="ptype">${esc(WHY[c])}</span></td></tr>`).join('');
$('selfTable').querySelector('tfoot').innerHTML = `<tr><td>Weighted score</td><td></td><td class="num">${R.reports.huma.composite.toFixed(2)}</td><td class="num">${R.reports.tori.composite.toFixed(2)}</td><td class="num">${today.toFixed(2)}</td><td class="num">${target.toFixed(2)}</td><td>${band(today)} today, ${band(target)} target</td></tr>`;
$('selfNote').textContent = 'Scores run from 0 to 4 and are weighted as in the rater’s method. Huma and Tori figures are the rater’s published scores; the gbUSD figures are the author’s.';

const largest = basket.holdings.reduce((a, h) => h.weight > a.weight ? h : a);
const bigB = basket.holdings.filter(h => h.gradeLow === 'B').reduce((a, h) => h.weight > a.weight ? h : a);
const STRESS = [
  [`Largest holding (${largest.name}, ${pct(largest.weight * 100, 1)}) defaults, half recovered`, largest.weight * 50],
  [`Largest B-grade holding (${bigB.name}, ${pct(bigB.weight * 100, 1)}) defaults, half recovered`, bigB.weight * 50],
  [`Every B-grade holding (${pct(bShare * 100, 0)} of the vault) loses a tenth`, bShare * 10],
  ['All holdings lose a fifth; the Treasury-bill sleeve holds', (1 - basket.cash) * 20],
];
$('stressTable').querySelector('tbody').innerHTML = STRESS.map(([c, v]) => `<tr><td>${esc(c)}</td><td class="num" style="color:var(--down)">−${v.toFixed(1)}%</td></tr>`).join('')
  + `<tr><td>Value feed marks a holding to zero</td><td class="num">Shown at once; a real loss, but nobody gains from it</td></tr>`
  + `<tr><td>A bug in the contract</td><td class="num">Up to all of it, until audited</td></tr>`;
$('stressNote').textContent = `The basket yields about ${pct(basket.yieldPct, 1)} a year before fees, so either of the first two cases would wipe out most of a year’s income.`;

const PATH = [
  ['Two audits, multisig keys, upgrade behind a timelock or frozen', 'Controls 2.00 → 3.50; lifts the BBB cap', { D9: 3.5 }],
  ['First-loss buffer enforced by the contract', 'Liabilities 2.00 → 4.00', { D5: 4 }],
  ['Two or more independent value signers, with a stressed value beside each', 'Valuation 2.25 → 3.50; Source 2.50 → 3.00', { D2: 3.5, D4: 3 }],
  ['Positions held in vault-owned accounts, not sent to issuers', 'Custody 2.00 → 3.50', { D3: 3.5 }],
  ['B-grade holdings capped at 5% each', 'Holdings 2.75 → 3.25; Credit 2.00 → 3.00; yield falls toward the Careful model', { D1: 3.25, D7: 3 }],
];
let run = { ...TODAY };
$('pathTable').querySelector('tbody').innerHTML = PATH.map(([fix, moves, ch]) => {
  run = { ...run, ...ch };
  const c = composite(run);
  return `<tr><td class="pname">${esc(fix)}</td><td><span class="ptype">${esc(moves)}</span></td><td class="num">${c.toFixed(2)} <span class="ptype">${band(c)}</span></td></tr>`;
}).join('');

const terms = [
  ['Basket yield (30-day)', pct(basket.yieldPct, 2)],
  ['Management fee', `${MGMT_FEE.toFixed(2)}% a year`],
  ['Performance fee', 'None'],
  ['Expected yield to depositors at launch', `${pct(launchNet, 2)} a year, before gas costs and any losses`],
  ['Expected yield once the full basket is allowed', `${pct(net, 2)} a year, before gas costs and any losses`],
  ['Treasury bill, 3-month', pct(tb, 2)],
  ['Deposits and withdrawals', 'Daily; up to 10% of the vault paid the same day, the rest as holdings allow'],
  ['Deposit cap at launch', '$5M'],
];
$('feeTerms').innerHTML = terms.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');

$('dimNote').textContent = `Weighted the same way as the rating. The vault's targets give ${target.toFixed(2)}, just inside the AAA band (3.60 and up): a half-point slip on any heavily weighted check would make it AA.`;

if (!chartDefaults()) noChart($('dimChart'));
else {
  const labels = R.dimensions.map(([, name]) => name.replace(' and ', ' & '));
  const ds = (label, src, color) => ({ label, data: R.dimensions.map(([c]) => src[c] ?? null), backgroundColor: color, maxBarThickness: 10 });
  new Chart($('dimChart'), {
    type: 'bar',
    data: { labels, datasets: [
      ds('Glass Box Vault (target)', TARGET, css('--wine')),
      ds('Prototype today', TODAY, css('--slate')),
      ds('Huma PST', R.reports.huma.dims, css('--steel')),
      ds('Tori trUSD', R.reports.tori.dims, css('--sand')),
    ] },
    options: { indexAxis: 'y', scales: { x: { min: 0, max: 4, ticks: { stepSize: 1 } }, y: { grid: { display: false }, ticks: { font: { size: 11.5 } } } },
      plugins: { tooltip: { callbacks: { label: c => `${c.dataset.label}: ${c.raw == null ? 'not scored' : c.raw.toFixed(2)}` } } } },
  });
}

// Build cost. Audit ranges are published market figures; the rest are estimates.
const COSTS = [
  ['Smart contracts: vault, mandate and risk guardian', 90, 200, 'Estimate: two senior engineers for 3 to 4 months, building on audited open-source vault code'],
  ['Value feed and public dashboard', 40, 100, 'Estimate: hourly pricing service, signed-attestation intake, web dashboard'],
  ['Two independent audits', 60, 300, 'Market range: $30K to $150K per audit for a vault with custom modules'],
  ['Bug bounty pool', 50, 100, 'Estimate: sized to the $5M launch cap'],
  ['Legal structure and terms', 50, 200, 'Estimate: depends heavily on country and who may deposit'],
];
const RUNNING = [100, 250]; // $K a year after launch: monitoring, audits of changes, attestations, hosting. Estimate.
const lo = COSTS.reduce((s, c) => s + c[1], 0), hi = COSTS.reduce((s, c) => s + c[2], 0);
const k = v => `$${v.toLocaleString('en-US')}K`;
$('costTable').querySelector('tbody').innerHTML = COSTS.map(([n, a, b, why]) => `<tr><td class="pname">${esc(n)}</td><td class="num">${k(a)}</td><td class="num">${k(b)}</td><td><span class="ptype">${esc(why)}</span></td></tr>`).join('');
$('costTable').querySelector('tfoot').innerHTML = `<tr><td>To launch</td><td class="num">${k(lo)}</td><td class="num">${k(hi)}</td><td></td></tr>
  <tr><td style="font-weight:400">Running costs each year after launch</td><td class="num" style="font-weight:400">${k(RUNNING[0])}</td><td class="num" style="font-weight:400">${k(RUNNING[1])}</td><td><span class="ptype">Estimate</span></td></tr>`;
const needM = v => v * 1000 / (MGMT_FEE / 100) / 1e6; // $K a year -> deposits in $M
kpis($('breakEven'), [
  ['Deposits to cover running costs', `$${needM(RUNNING[0]).toFixed(0)}M to $${needM(RUNNING[1]).toFixed(0)}M`, `at a ${MGMT_FEE.toFixed(2)}% fee`],
  ['Fee income at the $5M launch cap', `$${(5e6 * MGMT_FEE / 100 / 1000).toFixed(0)}K a year`, 'before any costs'],
]);
$('costNote').textContent = `Launching costs roughly ${k(lo)} to ${k(hi)}, and the fee would not cover even the running costs until deposits reach $${needM(RUNNING[0]).toFixed(0)}M or more. A vault like this needs a sponsor willing to fund the build, or a partner that already runs audited vault code. The cheapest route is to reuse an audited open-source vault and pay only for audits of the mandate and guardian modules.`;
