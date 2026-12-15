"""Conditional one-year scenarios. Inputs are assumptions, not fitted credit parameters."""
import csv
import json
import subprocess
from datetime import date
from pathlib import Path

import numpy as np
from scipy.optimize import linprog, minimize
from scipy.stats import beta, genpareto, norm, t

ROOT = Path(__file__).resolve().parents[1]
TRAIN, TEST = 4096, 100000
FEE, CASH, CAP, FLOOR = .005, .10, .20, 1.75
CASES = {
    'Reference': {},
    'Higher dependence': dict(rho=.7),
    'Reserve impairment': dict(coverage=1.08),
    'Yield compression': dict(cut=.04),
    'Shared depeg': dict(depeg=.20),
    'Withdrawal run': dict(run=.45),
    'Combined shock': dict(rho=.7, coverage=1.08, cut=.04, depeg=.20, run=.45, recovery=.35)
}


def inputs():
    # Use the site's actual eligibility and weight logic.
    js = """import {buildBasket,points} from './assets/basket.js';
    import fs from 'node:fs';
    const d=JSON.parse(fs.readFileSync('data/protocols.json'));
    console.log(JSON.stringify(buildBasket(d.protocols).holdings.map(h=>({...h,points:points(h)}))))"""
    holdings=json.loads(subprocess.check_output(['node','--input-type=module','-e',js],cwd=ROOT))
    d=json.loads((ROOT/'data/protocols.json').read_text())
    bill=(1-d['tbill3m']['rate']/100*91/360)**(-365/91)-1
    with (ROOT/'data/history.csv').open() as f:
        history=list(csv.DictReader(f))
    assets=[]
    for h in holdings:
        series=[r for r in history if r['product']==h['id'] and r['date']<=d['captured']]
        rates=np.array([float(r['apy_pct'])/100 for r in series])
        tvl=np.array([float(r['tvl_usd']) for r in series])
        asset=dict(id=h['id'],name=h['name'],apy=h['apy30']/100,weight=h['weight'],
                   points=h['points'],count=len(series),full=h['status']=='full')
        if len(series):
            dates = [date.fromisoformat(row['date']) for row in series]
            declines = np.array([1-tvl[i]/tvl[i-1] for i in range(1,len(tvl))
                                 if (dates[i]-dates[i-1]).days == 1])
            threshold = np.quantile(declines,.9)
            exceed = declines[declines>threshold]-threshold
            asset['exceedances']=len(exceed)
            # Monthly proxy validation, using only prior quotes for each forecast.
            # Require a complete contiguous sixty-day window.
            errors=[]
            for i in range(30,len(rates)-29):
                if (dates[i+29]-dates[i-30]).days!=59:
                    continue
                level=rates[i-30:i].mean()
                actual=rates[i:i+30].mean()
                ar=level+.65*(rates[i-1]-level)
                errors.append([abs(actual-level),abs(actual-ar)])
            if errors:
                asset['validation']=np.mean(errors,axis=0).tolist()
                asset['windows']=len(errors)
            if len(exceed)>=30 and threshold>0:
                shape,_,scale = genpareto.fit(exceed,floc=0)
                asset['pot'] = dict(shape=shape,threshold=threshold,scale=scale,
                    q99=min(1.,threshold+genpareto.ppf(1-.01*len(declines)/len(exceed),shape,scale=scale)))
            asset.update(start=series[0]['date'],end=series[-1]['date'],pool=series[0]['pool_id'],
                         mean30=rates[-30:].mean(),scale=rates[-90:].std(ddof=1),
                         drawdown=(tvl/np.maximum.accumulate(tvl)-1).min(),
                         history=rates[-90:].tolist())
        assets.append(asset)
    fallback=float(np.median([a['scale'] for a in assets if 'scale' in a]))
    for a in assets:
        a.setdefault('scale',fallback)
    return assets,bill


def simulate(assets,n,seed,rho=.3,coverage=1.18,vol=.095,drift=.025,recovery=.6,
             cut=0,depeg=.025,run=.12):
    rng=np.random.default_rng(seed)
    m=len(assets)
    # One-factor Student copula, common scale, structural marginal threshold.
    pd=norm.cdf((-np.log(coverage)-drift+.5*vol**2)/vol)
    common=rng.normal(size=n)
    scale=np.sqrt(rng.chisquare(5,n)/5)
    latent=(np.sqrt(rho)*common[:,None]+np.sqrt(1-rho)*rng.normal(size=(n,m)))/scale[:,None]
    default=latent<t.ppf(pd,5)
    # Monthly AR(1) deviations. Keep the quote as the long-run center.
    center=np.array([a['apy'] for a in assets])-cut
    sigma=np.array([a['scale'] for a in assets])
    z=rng.normal(size=(n,m))
    growth=np.ones_like(z)
    for _ in range(12):
        z=.65*z+np.sqrt(1-.65**2)*rng.normal(size=z.shape)
        growth*=(1+np.maximum(0,center+sigma*z))**(1/12)
    # A shared mark loss on survivors, capped at par. No double loss on defaults.
    event=t.cdf(common/scale,5)<depeg
    shock=event*np.minimum(1,.02+genpareto.ppf(rng.random(n),.25,scale=.04))
    principal=np.where(default,1-recovery,shock[:,None])
    returns=np.where(default,0,growth-1)-principal
    demand=np.clip(run+.06*rng.standard_normal(n)+.15*event+.10*default.any(axis=1),0,1)
    return returns,principal,demand,default,pd


def worst(x,fraction=.05):
    k=int(np.ceil(len(x)*fraction))
    return np.argpartition(x,k-1)[:k]


def solve(returns,points,bill):
    """Optimize on product returns only. Fixed bill income and fees shift all portfolios equally."""
    m=len(points)
    mu=returns.mean(axis=0)
    cov=np.cov(returns,rowvar=False)
    mass=1-CASH
    eq=np.ones(m)*mass/m
    bound=[(0,CAP)]*m
    constraints=[dict(type='eq',fun=lambda w:w.sum()-mass),
                 dict(type='ineq',fun=lambda w:w@points-mass*FLOOR)]
    def qp(fun):
        res=minimize(fun,eq,bounds=bound,constraints=constraints,method='SLSQP',
                     options={'ftol':1e-12,'maxiter':1000})
        if not res.success:
            raise RuntimeError(res.message)
        return res.x
    mv=qp(lambda w:w@cov@w)
    # Maximize mean excess divided by volatility. For negative excess on every
    # portfolio, the ratio rewards added risk, so use maximum mean instead.
    excess=mu-bill-FEE/mass
    common=dict(A_eq=[np.ones(m)],b_eq=[mass],bounds=bound,method='highs')
    best=linprog(-mu,A_ub=[-points],b_ub=[-mass*FLOOR],**common)
    if not best.success:
        raise RuntimeError(best.message)
    positive=bool(best.x@excess>0)
    ratio=qp(lambda w:-(w@excess)/np.sqrt(w@cov@w)) if positive else best.x
    # CVaR is the maximum of linear losses over all worst-k subsets.
    # Add the active subset until the LP lower bound meets realized tail loss.
    cuts=[]
    def cvar(target=None):
        w=best.x
        for _ in range(400):
            grad=-returns[worst(returns@w)].mean(axis=0)
            cuts.append(np.r_[grad,-1])
            A=[np.r_[-points,0],*cuts]
            b=[-mass*FLOOR]+[0]*len(cuts)
            if target is not None:
                A.append(np.r_[-mu,0]);b.append(-target)
            res=linprog(np.r_[np.zeros(m),1],A_ub=A,b_ub=b,A_eq=[np.r_[np.ones(m),0]],
                        b_eq=[mass],bounds=bound+[(None,None)],method='highs')
            if not res.success:
                raise RuntimeError(res.message)
            w=res.x[:-1]
            r=returns@w
            if -r[worst(r)].mean()-res.fun <= 1e-6:
                return w
        raise RuntimeError('CVaR tolerance not met')
    tail=cvar()
    frontier=[tail]+[cvar(target) for target in np.linspace(mu@tail,mu@best.x,9)[1:-1]]+[best.x]
    return mv,ratio,tail,frontier,positive


def evaluate(w,paths,bill):
    r,l,demand,_,_=paths
    net=r@w+CASH*bill-FEE
    loss=l@w
    tail=worst(net)
    levels=[.95,.99,.999]
    return dict(weights=w.tolist(),mean=net.mean(),vol=net.std(ddof=1),
                cvar=-net[tail].mean(),var=-net[tail].max(),under=(net<bill).mean(),
                expectedLoss=loss.mean(),se=net.std(ddof=1)/np.sqrt(len(net)),
                buffers=np.quantile(loss,levels,method='higher').tolist(),
                excessLoss=np.maximum(loss-.02,0).mean(),breach=(loss>.02).mean(),
                curve=np.quantile(net,[.001,.01,.05,.10,.25,.5,.75,.9,.95,.99,.999]).tolist(),
                contribution=(-w*r[tail].mean(axis=0)).tolist())


def run_case(assets,bill,params):
    train=simulate(assets,TRAIN,1729,**params)
    test=simulate(assets,TEST,20261208,**params)
    points=np.array([a['points'] for a in assets])
    mv,ratio,tail,frontier,positive=solve(train[0],points,bill)
    weights=[np.array([a['weight'] for a in assets]),np.full(len(assets),.9/len(assets)),mv,ratio,tail]
    r,l,demand,default,pd=test
    # Minimize carry cost of extra reserve + expected emergency funding penalty.
    reserve=[]
    for penalty in [.05,.10,.25]:
        fraction=1-.02/penalty
        level=max(.1,float(np.quantile(demand,fraction,method='higher')))
        objective=.02*(level-.10)+penalty*np.maximum(demand-level,0).mean()
        reserve.append(dict(penalty=penalty,level=level,objective=objective))
    return dict(params=params,reserve=reserve,pd=pd,ratio=positive,default=default.mean(axis=0).tolist(),
                joint=(default.sum(axis=1)>=2).mean(),assetMean=r.mean(axis=0).tolist(),
                loss=l.mean(axis=0).tolist(),liquidity=np.quantile(demand,[.95,.99,.999]).tolist(),
                shortage=np.maximum(demand-CASH,0).mean(),runProb=(demand>CASH).mean(),
                models=[evaluate(w,test,bill) for w in weights],
                frontier=[evaluate(w,test,bill) for w in frontier])


def main():
    assets,bill=inputs()
    result=dict(audits=[dict(n=n,k=k,mean=(k+1)/(n+2),
                     bounds=beta.ppf([.025,.975],1+k,1+n-k).tolist())
                     for n in [0,5,10,20] for k in range(n+1)],assets=assets,bill=bill,train=TRAIN,test=TEST,cases={})
    for name,params in CASES.items():
        case=run_case(assets,bill,params)
        result['cases'][name]=case
        print(name,case['pd'],case['models'][0]['mean'],case['models'][0]['cvar'],flush=True)
    (ROOT/'data/scenarios.json').write_text(json.dumps(result,allow_nan=False,indent=1)+'\n')


if __name__=='__main__':
    main()
