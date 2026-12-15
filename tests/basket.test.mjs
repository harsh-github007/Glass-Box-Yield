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

test('an unreachable cap leaves surplus unallocated', () => {
  const w = B.cappedWeights([5, 1], 1, 0.2);
  near(w[0], 0.2); near(w[1], 0.2);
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
  near(r.end, 1200 * 1.12, 1e-9);
  near(r.monthly, 1200 * (1.12 ** (1/12) - 1));
});

const standard = B.buildBasket(P, B.DEFAULT_RULES, data.tbill3m.rate);
const neutral = {group:'none',recovery:1,cut:0,fee:0,withdrawal:0};
test('all rule combinations conserve capital and respect the cap',()=>{
  for(const floor of B.GRADES) for(const cap of [.05,.2,.4,1])
    for(const cash of [0,.1,.9]) for(const indicativeHaircut of [0,.5,1]){
      const b=B.buildBasket(P,{...B.DEFAULT_RULES,floor,cap,cash,indicativeHaircut},4.23);
      near(b.cash+b.holdings.reduce((s,h)=>s+h.weight,0),1);
      assert.ok(b.largest<=cap+1e-10 && b.cash>=cash);
      assert.ok(b.holdings.every(h=>h.score>0));
    }
});
test('no eligible product leaves all capital in bills',()=>{
  const b=B.buildBasket([],B.DEFAULT_RULES,4.23);
  near(b.cash,1);near(b.yieldPct,4.23);near(b.effectiveN,1);
});
test('neutral stress reproduces the basket',()=>{
  near(B.stress(standard,neutral).net,standard.yieldPct);
});
test('largest single failure depends on capital at risk, independent of key order',()=>{
  for(const weights of [{tori:.15,huma:.35},{huma:.35,tori:.15}]){
    const basket=B.modelPortfolio(P,weights,4);
    const r=B.stress(basket,{...neutral,group:'largest',recovery:.6});
    near(basket.cash,.50);
    near(r.affected,.35);
    near(r.loss,14);
    assert.deepEqual(r.rows.filter(h=>h.hit).map(h=>h.id),['huma']);
    near(r.net,.50*4+.15*P.find(p=>p.id==='tori').apy30-14);
  }
});
test('a largest-name shock selects one tied holding or none in an all-bill portfolio',()=>{
  const tied=B.modelPortfolio(P,{tori:.4,huma:.4},4);
  const shock={...neutral,group:'largest',recovery:0};
  near(B.stress(tied,shock).loss,40);
  const bills=B.modelPortfolio(P,{tori:0},4);
  near(B.stress(bills,shock).net,4);
  assert.equal(B.stress(bills,shock).threshold,null);
});
test('fixed portfolios reject unfunded positions, missing yields and ambiguous units',()=>{
  for(const weights of [{tori:.8,huma:.3},{huma:-.1},{huma:NaN},{unknown:.5}]){
    assert.throws(()=>B.modelPortfolio(P,weights,4),RangeError);
  }
  assert.throws(()=>B.modelPortfolio([{id:'x',apy30:null}],{x:.2},4),RangeError);
  for(const invalid of [{recovery:60},{withdrawal:25},{fee:-1},{cut:NaN}]){
    assert.throws(()=>B.stress(standard,{...neutral,...invalid}),RangeError);
  }
});
test('recovery and liquidity are separate',()=>{
  const r=B.stress(standard,{...neutral,group:'largest',recovery:.6,withdrawal:.25});
  near(r.loss,8);near(r.gap,.15);
  near(B.stress(standard,{...neutral,group:'largest',recovery:r.threshold}).net,standard.tbill);
});
test('full loss leaves only the bill sleeve and deducts the fee once',()=>{
  const r=B.stress(standard,{...neutral,group:'all',recovery:0,fee:.5});
  near(r.net,.1*standard.tbill-90-.5);
});

test('91-day discount conversion and research weights match the browser',()=>{
  const research=JSON.parse(fs.readFileSync(new URL('../data/scenarios.json',import.meta.url)));
  const rate=B.billAPY(data.tbill3m.rate);
  near(rate,4.406154090844705);
  near(research.bill*100,rate);
  const basket=B.buildBasket(P,B.DEFAULT_RULES,rate);
  near(basket.yieldPct,9.67764796672);
  for(const [i,h] of basket.holdings.entries()){
    assert.equal(h.id,research.assets[i].id);
    near(h.weight,research.cases.Reference.models[0].weights[i]);
  }
});
test('common counterparty exposure counts each position once',()=>{
  const r=B.linkedStress([.2,.2,.1],[0,1,1],.6);
  near(r.exposure,.4);near(r.loss,.16);near(r.uncovered,.14);
  near(B.linkedStress([.2],[],.6).loss,0);
});
