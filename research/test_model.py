"""Independent checks of the committed experiments. Run from research/."""
import json
import unittest
from pathlib import Path
import numpy as np
from scipy.optimize import linprog
from scipy.sparse import eye,hstack
import model as m


class ResearchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data=json.loads((m.ROOT/'data/scenarios.json').read_text())
        cls.assets,cls.bill=m.inputs()
        cls.points=np.array([a['points'] for a in cls.assets])

    def test_cutoff(self):
        # Only calculated statistics can differ in the last bits across platforms.
        derived = {'mean30', 'scale', 'drawdown', 'validation', 'pot'}
        for actual, saved in zip(self.assets, self.data['assets'], strict=True):
            self.assertEqual(actual.keys(), saved.keys(), actual['id'])
            for field, value in actual.items():
                with self.subTest(product=actual['id'], field=field):
                    expected = saved[field]
                    if field not in derived:
                        self.assertEqual(value, expected)
                        continue
                    if field == 'pot':
                        self.assertEqual(value.keys(), expected.keys())
                        for metric in value:
                            self.assertAlmostEqual(value[metric], expected[metric],
                                                   delta=1e-14, msg=metric)
                    else:
                        np.testing.assert_allclose(value, expected, rtol=0, atol=1e-14,
                                                   strict=True, equal_nan=False)
        self.assertEqual(sum(a['count'] for a in self.assets),1908)
        self.assertTrue(all(a.get('end','')<='2026-12-08' for a in self.assets))

    def test_constraints_and_tail_contributions(self):
        for c in self.data['cases'].values():
            for o in c['models']+c['frontier']:
                w=np.array(o['weights'])
                self.assertAlmostEqual(w.sum(),.9)
                self.assertTrue(w.min()>=-1e-8 and w.max()<=.20000001)
                self.assertGreaterEqual(w@self.points,.9*1.75-1e-8)
                self.assertAlmostEqual(sum(o['contribution'])+.005-.1*self.bill,o['cvar'])
                self.assertEqual(sorted(o['buffers']),o['buffers'])

    def test_rockafellar_uryasev_epigraph(self):
        # Full sparse LP with a separate slack per scenario. The production
        # solver instead separates the worst-subset inequalities iteratively.
        r=m.simulate(self.assets,m.TRAIN,1729)[0]
        n,p=r.shape
        k=int(np.ceil(.05*n))
        A=hstack([-r,-np.ones((n,1)),-eye(n)])
        from scipy.sparse import vstack
        A=vstack([A,np.r_[-self.points,np.zeros(n+1)][None,:]])
        sol=linprog(np.r_[np.zeros(p),1,np.ones(n)/k],A_ub=A,
                    b_ub=np.r_[np.zeros(n),-.9*1.75],
                    A_eq=np.r_[np.ones(p),np.zeros(n+1)][None,:],b_eq=[.9],
                    bounds=[(0,.2)]*p+[(None,None)]+[(0,None)]*n,method='highs')
        self.assertTrue(sol.success)
        w=self.data['cases']['Reference']['models'][4]['weights']
        self.assertLess(abs(np.sort(-(r@w))[-k:].mean()-sol.fun),1.1e-6)

    def test_validation_draws(self):
        for name,params in m.CASES.items():
            c=self.data['cases'][name]
            r,l,d,f,p=m.simulate(self.assets,m.TEST,20261208,**params)
            self.assertLess(np.max(abs(f.mean(axis=0)-p)),5*np.sqrt(p*(1-p)/m.TEST))
            for o in c['models']:
                w=o['weights']
                net=r@w+.1*self.bill-.005
                self.assertAlmostEqual(net.mean(),o['mean'])
                self.assertAlmostEqual(-np.sort(net)[:5000].mean(),o['cvar'])
                self.assertAlmostEqual((l@w>.02).mean(),o['breach'])
            for choice in c['reserve']:
                x=choice['level']
                def cost(v):
                    return .02*(v-.10)+choice['penalty']*np.maximum(d-v,0).mean()
                for v in [max(.1,x-.001),min(1,x+.001)]:
                    self.assertLessEqual(cost(x),cost(v)+1e-9)

    def test_posterior(self):
        for row in self.data['audits']:
            self.assertAlmostEqual(row['mean'],(row['k']+1)/(row['n']+2))
            self.assertLess(row['bounds'][0],row['mean'])
            self.assertGreater(row['bounds'][1],row['mean'])


if __name__=='__main__':
    unittest.main()
