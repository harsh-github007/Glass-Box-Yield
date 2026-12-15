"""Rebuild the README figure from the two disclosure-basket evaluation samples."""
import json

import numpy as np

import model


def main():
    saved = json.loads((model.ROOT / "data/scenarios.json").read_text())
    assets, bill = model.inputs()
    weights = np.array([a["weight"] for a in assets])
    svg = ['''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 920 436" width="920" height="436" role="img" aria-labelledby="title desc">
<title id="title">One-year net return in the lowest ten percentiles</title>
<desc id="desc">Higher dependence increases the fifth percentile return but reduces the first percentile return. Each curve uses 100,000 simulations for the disclosure basket.</desc>
<rect width="920" height="436" rx="14" fill="#f6f9fb"/>
<g font-family="Arial, Helvetica, sans-serif" font-size="16" fill="#314b5e" style="font-variant-numeric:tabular-nums">
<text x="26" y="39" font-size="22" font-weight="bold" fill="#183145">One-year net return</text>''']

    def x(p):
        return 83 + 78.6 * p

    def y(r):
        return 131 - 490 * r

    for tick in range(-50, 11, 10):
        row = y(tick / 100)
        color = '#7a909f' if tick == 0 else '#d7e2e8'
        svg.append(f'<path d="M83 {row}H869" stroke="{color}"/>')
        svg.append(f'<text x="69" y="{row+5}" text-anchor="end">{tick}%</text>')
    for p in range(11):
        if p in (1, 5):
            svg.append(f'<path d="M{x(p):g} 82V376" stroke="#91a6b3" stroke-dasharray="3 4"/>')
        svg.append(f'<text x="{x(p):g}" y="400" text-anchor="middle">{p}</text>')
    svg.append('<text x="476" y="425" text-anchor="middle">Percentile of simulated returns</text>')

    for i, (name, color, key) in enumerate([
        ('Reference', '#00736a', 389), ('Higher dependence', '#ac501e', 609)
    ]):
        case = saved['cases'][name]
        basket = case['models'][0]
        sample = model.simulate(assets, model.TEST, 20261208, **case['params'])[0]
        net = sample @ weights + model.CASH * bill - model.FEE
        # Display every 0.025 percentile, with finer spacing at the lower endpoint.
        ranks = np.r_[np.arange(0, .025, .001), np.arange(1, 401) / 40]
        rates = np.quantile(net, ranks / 100)
        markers = np.searchsorted(ranks, [1., 5., 10.])
        np.testing.assert_allclose(rates[markers], basket['curve'][1:4], atol=1e-10)
        np.testing.assert_allclose(-net[model.worst(net)].mean(), basket['cvar'], atol=1e-10)
        line = ' '.join(f'{x(p):.1f},{y(r):.1f}' for p, r in zip(ranks, rates))
        rho = case['params'].get('rho', .3)
        dash = ' stroke-dasharray="8 4"' if i else ''
        svg.append(f'<g stroke="{color}" stroke-width="3" fill="none" stroke-linejoin="round">')
        svg.append(f'<path d="M{key} 33h34"{dash}/><polyline points="{line}"{dash}/></g>')
        svg.append(f'<text x="{key+44}" y="39" fill="{color}" font-weight="bold">{name} (ρ = {rho:.2f})</text>')
        for j, p in enumerate((1, 5)):
            r = basket['curve'][j+1]
            left = i == j
            tx, ty = x(p) + (-10 if left else 10), y(r) + (-14 if left else 23)
            anchor = 'end' if left else 'start'
            svg.append(f'<circle cx="{x(p):g}" cy="{y(r):.1f}" r="5" fill="{color}" stroke="white" stroke-width="2"/>')
            svg.append(f'<text x="{tx:g}" y="{ty:.1f}" text-anchor="{anchor}" font-weight="bold" '
                       f'fill="{color}" stroke="#f6f9fb" stroke-width="4" paint-order="stroke">{r:+.2%}</text>')

    svg.append('</g></svg>')
    (model.ROOT / 'assets/tail-risk.svg').write_text('\n'.join(svg) + '\n')


if __name__ == '__main__':
    main()
