import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as B from '../assets/basket.js';

const data = JSON.parse(fs.readFileSync(new URL('../data/protocols.json', import.meta.url)));
const P = data.protocols;
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);

test('rated deposits match the published total of $497.0M', () => {
  const full = P.filter(p => p.status === 'full').reduce((s, p) => s + p.tvl, 0);
  near(full, 497.05, 1e-6);
  assert.equal(P.length, 37);
});

test('points use the composite for full ratings and band midpoints otherwise', () => {
  near(B.points({ status: 'full', composite: 2.96, gradeLow: 'A' }), 2.96);
  near(B.points({ status: 'indicative', gradeLow: 'B' }), 1.45);
  near(B.points({ status: 'indicative', gradeLow: 'C' }), 0.6);
});

test('exclusion rules', () => {
  assert.equal(B.exclusionReason({ status: 'unrated', tvl: 100, apy30: 5 }), 'No rating');
  assert.equal(B.exclusionReason({ status: 'indicative', gradeLow: 'C', tvl: 100, apy30: 5 }), 'Grade below B');
  assert.equal(B.exclusionReason({ status: 'indicative', gradeLow: 'B', tvl: 10, apy30: 5 }), 'Deposits under $20M');
  assert.equal(B.exclusionReason({ status: 'indicative', gradeLow: 'B', tvl: 30, apy30: null }), 'No published yield');
  assert.equal(B.exclusionReason({ status: 'indicative', gradeLow: 'B', tvl: 30, apy30: 5 }), null);
});

test('capped weights sum to the total and respect the cap', () => {
  const w = B.cappedWeights([10, 1, 1, 1, 1, 1], 0.9, 0.2);
  near(w.reduce((s, x) => s + x, 0), 0.9);
  assert.ok(w.every(x => x <= 0.2 + 1e-12));
  near(w[0], 0.2);
  near(w[1], 0.14);
});

test('an unreachable cap falls back to equal weight', () => {
  const w = B.cappedWeights([5, 1], 1, 0.2);
  near(w[0], 0.5); near(w[1], 0.5);
});

test('the standard basket', () => {
  const b = B.buildBasket(P, B.DEFAULT_RULES, data.tbill3m.rate);
  assert.deepEqual(b.holdings.map(h => h.id).sort(), ['aegis', 'apyx', 'huma', 'jpeg', 'onre', 'tori', 'unitas', 'yuzu']);
  near(b.holdings.reduce((s, h) => s + h.weight, 0) + b.cash, 1);
  assert.ok(b.largest <= 0.2 + 1e-12);
  const y = b.holdings.reduce((s, h) => s + h.weight * h.apy30, 0) + 0.1 * data.tbill3m.rate;
  near(b.yieldPct, y);
  near(b.fullShare, 0.4, 1e-9);
});

test('income projection compounds monthly', () => {
  const r = B.projectIncome(1200, 12, 12);
  near(r.end, 1200 * 1.01 ** 12, 1e-9);
  near(r.monthly, 12);
});
