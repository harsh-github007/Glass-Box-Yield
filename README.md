# Glass Box Yield

[![Tests](https://github.com/harsh-github007/Glass-Box-Yield/actions/workflows/tests.yml/badge.svg)](https://github.com/harsh-github007/Glass-Box-Yield/actions/workflows/tests.yml)

Glass Box Yield compares reserve disclosures and yields for 37 on-chain dollar products. The study uses the data snapshot from 8 December 2026. The standard basket contains eight products and a 10% allocation to Treasury bills.

[Published site](https://harsh-github007.github.io/Glass-Box-Yield/) · [Basket model](assets/basket.js) · [Model tests](tests/basket.test.mjs)

![Overview of disclosures, product yields and the Treasury benchmark](assets/screenshot.png)

## Local preview

1. Install Python 3.
2. Open a terminal in the root directory of the repository.
3. Use this command to start the local server.

```sh
python3 -m http.server 8183 --bind 127.0.0.1
```

4. Open the [local overview](http://127.0.0.1:8183/).
5. Select **Explore portfolio risk**.

The site uses static HTML, CSS and JavaScript. The repository includes [Chart.js](assets/vendor/chart.umd.js). The dashboard needs no build step or wallet.

## Risk lab

[Local dashboard](http://127.0.0.1:8183/research.html) · [IEEE-format paper](paper/glass-box.pdf) · [LaTeX source](paper/glass-box.tex) · [Model code](research/model.py)

The risk lab tests five allocations under seven sets of assumptions. The experiment uses eight products, 10% in bills and a 0.50% annual fee. Each scenario uses 4,096 paths for optimization and 100,000 separate paths for evaluation.

1. Open **Risk lab**.
2. Select **Reference**.
3. Select **Disclosure basket**.
4. Record the mean net return and conditional value at risk (CVaR).
5. Select **Higher dependence**.
6. Compare the average loss in the worst 5% of outcomes.
7. Select **Export results** to get the five allocations and their risk estimates.

| Disclosure basket | Mean net return | CVaR at 95% | Principal loss at the 99th percentile |
| --- | ---: | ---: | ---: |
| Reference | 7.95% | 7.62% | 18.30% |
| Higher dependence | 7.99% | 11.97% | 26.31% |
| Combined shock | −4.71% | 55.78% | 58.50% |

The **Basket** page tests one failure scenario with editable allocation rules. The **Risk lab** uses fixed rules for comparisons. Changes on the two pages are independent.

![Portfolio comparison and simulated loss estimates](assets/screenshot-lab.png)

### Credit and allocation

The structural model uses hypothetical asset coverage, volatility and drift. A Student t copula links defaults. The common depeg scenario applies a price shock only to surviving products. Disclosure scores do not determine default probabilities.

The network outage test counts each product that lists the selected chain. This gives an upper bound for products on multiple chains. The custodian test uses the products that you select. The links are hypothetical.

The optimizer compares disclosure weights, equal weights, minimum variance, maximum excess return per unit of risk and minimum CVaR. If no allocation has positive training excess return, the fourth method maximizes mean return.

The minimum-CVaR allocation has a 7.09% tail loss on the reference evaluation paths. Equal weights give 7.01%. The optimizer uses different paths for training. This experiment does not establish a superior trading rule.

### Capital and liquidity

1. Open [First-loss capital and liquidity](http://127.0.0.1:8183/research.html#capital).
2. Set deposits to $5 million.
3. Select 99% coverage.
4. Set annual operating costs to $150,000.
5. Compare the capital target with the proposed 2% buffer.
6. Change the shortfall cost to check the reserve calculation.

The capital target uses principal loss before income. The liquidity target uses withdrawal demand. The cost calculation uses a 2% annual cost for extra reserves. The model keeps these calculations separate.

The reference case has an 18.30% principal loss at the 99th percentile. The proposed 2% buffer fails to cover all principal losses on 11.52% of paths. These figures depend on the assumptions. They do not establish a safe capital level.

### Historical checks

The [daily file](data/history.csv) contains 1,908 observations for seven pools through 8 December 2026. The last column identifies the [DeFiLlama pool](https://api-docs.defillama.com/). Yuzu uses the Plasma pool as a proxy. Huma has no matched history. Its yield model uses the median standard deviation from the other pools.

The monthly check compares the previous 30-day average with an estimate that includes the last quote. Six pools have enough data. The test windows overlap.

The extreme value model uses daily declines in pool deposits. Only Aegis and Yuzu have enough exceedances for the specified fit. Deposit changes cannot identify token price losses. The depeg severity distribution is hypothetical.

The Bayesian calculation starts with a uniform prior. Enter hypothetical checks to examine the uncertainty in disclosure confirmation rates. The analysis does not infer credit risk from these checks.

## Example of a product failure

1. Open [Basket](http://127.0.0.1:8183/instrument.html#stress).
2. Select **No stress** to check the initial annual yield of 9.68%.
3. Select **Huma** under **Failed exposure**.
4. Set **Recovery** to 60%.
5. Set **Immediate withdrawals** to 25%.
6. Compare the result with the Treasury benchmark.
7. Select **Export CSV** to get the results for each product.

| Measure | Model result |
| --- | ---: |
| Huma weight | 20.00% |
| Income from the other products and bills | 8.13% |
| Principal loss | 8.00% |
| One-year net return | 0.13% |
| Treasury benchmark | 4.41% |
| Recovery necessary to match the benchmark | 81.4% |
| Immediate withdrawal gap | 15.00% |

The failed product earns no income. The model returns the recovered principal at year end. A yield cut applies to the other products. The minimum yield after the cut is zero. The fee applies once to the initial capital.

The withdrawal test uses only the Treasury allocation for immediate payments. The gap is the amount that needs another source of funds. The model does not deduct this amount from the annual return.

![Recovery rate and net return in the failure scenario](assets/screenshot-stress.png)

## Basket rules

The model uses the lower grade of each indicative range. A product needs grade B or higher, deposits of at least $20 million and a published yield.

A full rating uses the published score. An indicative rating uses the midpoint of the grade band. The confidence factor is 1 for a full rating and 0.5 for an indicative rating.

```text
Score = disclosure points × confidence factor × √deposits
Effective holdings = 1 / sum of squared weights
Annual yield = sum of (product weight × product APY) + bill weight × bill rate
Monthly rate = (1 + annual yield as a decimal) ^ (1/12) − 1
```

The model reserves at least 10% for Treasury bills. It allocates the rest in proportion to the scores. Each product has a 20% limit. The model allocates excess capital to other eligible products up to their limits. Any remainder stays in bills.

1. Select **A** under **Lowest grade allowed**.
2. Check the allocation of 20% to Huma and 80% to bills.
3. Select **Reset** to restore the initial allocation rules.

**Reset** changes the allocation rules. **No stress** removes the failure, fee, yield cut and withdrawal request.

## Site map

| Page | Contents |
| --- | --- |
| [Overview](index.html) | Yield and disclosure comparison |
| [Ratings](ratings.html) | Filter and sort 37 products by disclosed data |
| [Reports](reports.html) | Nine disclosure dimensions for Huma and Tori |
| [Basket](instrument.html) | Allocation rules, stress test, holdings and exit criteria |
| [Risk lab](research.html) | Credit scenarios, portfolio optimization, capital and historical checks |
| [Vault](proposal.html) | Design assumptions, fees and estimated costs |
| [Guide](guide.html) | Three example portfolios and an income calculator |
| [Method](method.html) | Sources, formulas and limits |

## Sources and limits

The [product file](data/protocols.json) contains two full ratings, 29 indicative ratings and six products without a rating. The [report file](data/reports.json) contains the two full assessments. The source is [Protocol Transparency Ratings](https://www.accountable.capital/ratings).

The data use 30-day average annual yields from DefiLlama and rwa.xyz. The model uses the [FRED DTB3 series](https://fred.stlouisfed.org/series/DTB3) as a benchmark. The saved discount quote is 4.23%. The [Treasury discount convention](https://treasurydirect.gov/marketable-securities/understanding-pricing/) gives a 91-day price per dollar of 1 − 0.0423 × 91/360. Reinvestment at the same rate gives an effective annual rate of 4.41%. The rates are historical.

A disclosure grade describes the information available to the public. It does not establish solvency. The stress tests use hypothetical events. They do not estimate default probabilities. This independent study has no affiliation with Accountable, RockawayX or the issuers.

The [vault prototype](vault/programs/gb-vault/src/lib.rs) is separate from the website. The [project brief](vault/AUDIT.md) lists it as undeployed and unaudited.

## Verification

1. Install Node.js 18 or a later version.
2. Open a second terminal in the repository directory.
3. Use `npm test` to check the website calculations.
4. Push **Ctrl+C** in the first terminal to stop the server.

The tests cover the snapshot, eligibility, allocation limits, income calculations, recovery and withdrawal gaps. They do not test the vault program.

## Reproduce the risk analysis

The website reads [saved simulation results](data/scenarios.json). The following steps regenerate these results from the archived data.

1. Install Python 3.12 and Node.js 22.
2. Open a terminal in the root directory of the repository.
3. On macOS or Linux, use these commands in sequence.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r research/requirements.txt
python research/model.py
python -m unittest discover -s research
npm test
```

The Python tests compare the reference CVaR solution with an independent linear program. They also check the withdrawal reserve, default frequencies, capital limits and the sum of tail contributions.

The [import script](research/import_history.py) is optional. It accepts a directory of archived chart responses with names of the form `gb-PRODUCT.json`. The `POOLS` table gives the product and pool identifiers. The importer replaces the daily file. The saved CSV is sufficient to reproduce the study.

To compile the paper with Tectonic, use `tectonic paper/glass-box.tex`.
