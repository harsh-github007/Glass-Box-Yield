# Glass Box Yield

**Credit risk and portfolio optimization for on-chain dollar products**

[Published site](https://harsh-github007.github.io/Glass-Box-Yield/) · [Run this version](#run-this-version) · [Research paper (PDF)](paper/glass-box.pdf) · [Python model](research/model.py) · [Simulation results](data/scenarios.json)

Glass Box Yield screens 37 on-chain dollar products for reserve disclosure, deposit size and yield. Eight products qualify. The study compares five portfolios across seven one-year scenarios.

The yields come from a historical snapshot. The model uses hypothetical defaults, recoveries and withdrawals.

## How much risk does the average return hide?

When credit risk factors move together more closely, the simulated mean net return changes from 7.95% to 7.99%. **The average loss in the worst 5% of outcomes increases from 7.62% to 11.97%.**

![Simulated one-year returns for the disclosure basket. At the first percentile, the return falls from −13.11% to −23.21% under higher dependence.](assets/tail-risk.svg)

At the fifth percentile, the return improves from −0.60% to +1.31%. At the first percentile, it falls from −13.11% to −23.21%. The fifth percentile alone misses the increase in severe losses.

Each curve shows the lowest 10% of 100,000 simulated returns. Both portfolios hold the same eight products and 10% in Treasury bills. Only the correlation (ρ) between the underlying credit factors changes. The assumed annual default probability stays at 2.51% per product.

## Run this version

The published site can differ from this branch. The local dashboard needs only Python 3 and a browser. The repository includes the data and [Chart.js](assets/vendor/chart.umd.js).

1. Open a terminal in the repository root.
2. Start the local server.

   ```sh
   python3 -m http.server 8183 --bind 127.0.0.1
   ```

3. Open the [Risk lab](http://127.0.0.1:8183/research.html).
4. Select **Disclosure basket** under **Portfolio**.
5. Change **Scenario** from **Reference** to **Higher dependence**.
6. Compare **Mean net return** with **Worst 5% mean loss**.
7. Select **Export results** to save all five portfolios for that scenario.

The file `glass-box-scenarios.csv` uses decimal fractions. For example, `0.10` means 10%. After the last test, press **Ctrl+C** in the terminal to stop the server.

<details>
<summary>Dashboard preview and page guide</summary>

![Risk lab with portfolio controls, loss estimates and the return distribution](assets/screenshot-lab.png)

| Local page | Task |
| --- | --- |
| [Overview](http://127.0.0.1:8183/) | Compare the basket yield with the Treasury benchmark. |
| [Ratings](http://127.0.0.1:8183/ratings.html) | Filter the 37 products by grade and other criteria. |
| [Reports](http://127.0.0.1:8183/reports.html) | Compare Huma and Tori across nine disclosure categories. |
| [Basket](http://127.0.0.1:8183/instrument.html) | Change the allocation rules or test a failure. |
| [Risk lab](http://127.0.0.1:8183/research.html) | Compare portfolios and identify the sources of loss. |
| [Vault](http://127.0.0.1:8183/proposal.html) | Check the proposed fees, costs and capital structure. |
| [Guide](http://127.0.0.1:8183/guide.html) | Estimate income for three example portfolios. |
| [Method](http://127.0.0.1:8183/method.html) | Review the data sources, formulas and limitations. |

</details>

## Compare the portfolios

The optimizer uses 4,096 simulated paths per scenario. The model then tests all five portfolios on 100,000 separate paths under the same assumptions. Each portfolio pays an annual fee of 0.50% of initial capital.

The table shows the **Reference** scenario. Conditional value at risk (CVaR) at 95% is the mean net loss in the worst 5% of outcomes. **Below bills** gives the share of paths with a return below the 4.41% Treasury benchmark.

| Portfolio | Mean net return | Volatility | 95% CVaR | Below bills |
| --- | ---: | ---: | ---: | ---: |
| Disclosure basket | 7.95% | 4.24% | 7.62% | 8.59% |
| Equal weight | 7.89% | 4.06% | 7.01% | 12.32% |
| Minimum variance | 7.69% | 4.06% | 7.15% | 11.42% |
| Maximum excess / risk | 9.22% | 4.56% | 7.29% | 9.15% |
| Minimum CVaR | 8.24% | 4.18% | 7.09% | 9.56% |

**Equal weights gave the lowest CVaR on the evaluation paths.** The minimum-CVaR portfolio had a higher mean return. One test cannot establish which strategy will perform better in practice.

<details>
<summary>Allocation rules and mathematical model</summary>

### Portfolio selection

The [basket rules](assets/basket.js) require grade B or higher, at least $20 million in deposits and a published yield. Eight of the 37 products qualify. The model uses the lower grade in each indicative range.

```text
Allocation score = disclosure points × confidence factor × √deposits
Gross yield      = sum of (product weight × product yield) + bill weight × bill yield
```

Full ratings use the published score and a confidence factor of 1. Indicative ratings use the grade band midpoint and a factor of 0.5. The model distributes capital in proportion to these scores.

The basket keeps at least 10% in bills. Each product has a 20% limit. The model distributes excess capital to eligible products below the limit. Any balance stays in bills.

### Credit and yield

| Component | Reference assumptions |
| --- | --- |
| Structural credit model | Assets equal 1.18 times liabilities. Annual asset drift is 2.5%. Annual volatility is 9.5%. |
| Joint defaults | A Student t copula links credit factors. It uses five degrees of freedom and a correlation of 0.30. |
| Recovery | A failed product earns no income. The model recovers 60% of its principal. |
| Loss of the dollar peg | A common price shock can affect surviving products. The annual event probability is 2.5%. |
| Yield | Monthly deviations follow an AR(1) process with a coefficient of 0.65. Annual yields have a lower limit of zero. |

The [optimizer](research/model.py) assigns 90% to products and 10% to bills. It requires at least 1.75 weighted average disclosure points for the product allocation. It excludes short positions.

The ratio objective divides mean excess return over bills by volatility. If no feasible portfolio has positive mean excess return in training, the model maximizes mean return.

The CVaR solver adds a linear constraint for the worst 5% of paths at each iteration. An [independent linear program](research/test_model.py) checks the reference solution. The [IEEE-format paper](paper/glass-box.pdf) gives the equations and references.

</details>

## Test the capital buffer

The proposal sets aside 2% of deposits to absorb principal losses. In the reference case, losses exceed that buffer on **11.52% of paths**. At the proposed USD 5 million limit, the buffer is USD 100,000. The simulated principal loss at the 99th percentile is approximately USD 915,197.

The table uses the disclosure basket. The last two columns show the 99th percentile as a share of initial deposits. Principal loss excludes income. Withdrawal demand measures the cash that depositors request.

| Scenario | Mean net return | 95% CVaR | Principal loss | Withdrawal demand |
| --- | ---: | ---: | ---: | ---: |
| Reference | 7.95% | 7.62% | 18.30% | 37.84% |
| Higher dependence | 7.99% | 11.97% | 26.31% | 38.32% |
| Reserve impairment | 2.24% | 24.61% | 30.65% | 39.02% |
| Yield compression | 4.44% | 10.03% | 18.30% | 37.84% |
| Shared depeg | 6.86% | 12.89% | 23.69% | 43.97% |
| Withdrawal run | 7.95% | 7.62% | 18.30% | 70.84% |
| Combined shock | −4.71% | 55.78% | 58.50% | 79.86% |

In **Withdrawal run**, the model increases demand for cash. It excludes forced sales and emergency funding costs from portfolio returns. This explains why the return and CVaR stay the same.

<details>
<summary>Check the capital target, liquidity and operating costs</summary>

1. Open the [capital controls](http://127.0.0.1:8183/research.html#capital).
2. Select the **Reference** scenario.
3. Select **Disclosure basket**.
4. Set **Deposits in USD millions** to `5`.
5. Select **99%** under **Coverage level**.
6. Compare the capital target with the proposed buffer.

The model assumes that only bills can fund immediate withdrawals. It assigns an annual cost of 2% to reserves above the initial 10%. With a 10% penalty for a cash shortfall, the lowest simulated cost occurs at 18.98% in bills.

A 0.50% fee on USD 5 million generates USD 25,000 a year. Annual operating costs of USD 150,000 require USD 30 million in deposits at that fee.

The [credit controls](http://127.0.0.1:8183/research.html#credit) test reserve coverage, network outages and shared custodians separately. The outage test counts each listed product in full. This gives an upper bound for products on multiple networks. Custodian links are hypothetical.

These controls and the capital inputs do not change the saved simulation paths.

</details>

## Test a single failure

In [basket.js](assets/basket.js), enter weights, recovery and withdrawal as fractions. For example, use `0.60` for 60% recovery. Enter the fee and yield cut in percentage points. Use `0.25` for a 25 basis point fee. Fixed product weights must total 100% or less. The balance stays in bills.

The `largest` scenario selects one product with the highest weight. If weights tie, the first product at that weight fails.

The **Basket** page calculates weights from your allocation rules. Changes on this page do not change the **Risk lab** results.

1. Open the [basket stress test](http://127.0.0.1:8183/instrument.html#stress).
2. Select **Reset** to restore the allocation rules.
3. Select **No stress** to clear the fee, yield cut and withdrawal request.
4. Select **Huma** under **Failed exposure**.
5. Set **Recovery** to 60%.
6. Set **Immediate withdrawals** to 25%.
7. Select **Export CSV** to save the calculation for each holding.

Huma accounts for 20% of the basket. A 60% recovery gives a principal loss of 8%. The other products and bills earn 8.13% of initial capital. The one-year net return falls from **9.68% to 0.13%**.

The model needs 81.4% recovery to match the Treasury benchmark. The 10% bill allocation leaves a 15% withdrawal gap. The model treats that gap as a cash requirement.

<details>
<summary>Recovery chart and calculation</summary>

![Huma failure with 60% recovery, zero fees and a 15% withdrawal gap](assets/screenshot-stress.png)

```text
Principal loss   = 20% × (1 − 60%) = 8.00%
Net return       = 8.13% − 8.00% − 0.00% = 0.13%
Withdrawal gap   = max(0, 25% − 10%) = 15.00%
```

The failed product returns the recovered principal at year end. The calculation assumes no yield cut on the other products.

</details>

## Data and limitations

| Source | Use and limits |
| --- | --- |
| [Product snapshot](data/protocols.json) | The 8 December 2026 snapshot contains two full ratings, 29 indicative ratings and six products without ratings. Yield dates vary. |
| [Disclosure reports](data/reports.json) | [Protocol Transparency Ratings](https://www.accountable.capital/ratings) supplies the grades. A grade measures public disclosure. It cannot establish solvency. |
| [Daily observations](data/history.csv) | The file contains 1,908 daily observations from seven [DeFiLlama](https://api-docs.defillama.com/) pools. Each row includes the pool identifier. |
| [Treasury bills](https://fred.stlouisfed.org/series/DTB3) | The saved discount rate for 4 December 2026 is 4.23%. The [Treasury pricing formula](https://treasurydirect.gov/marketable-securities/understanding-pricing/) gives 4.41% annually with constant 91-day reinvestment. |

**Yield forecasts.** The [historical check](http://127.0.0.1:8183/research.html#evidence) tests forecasts of the next 30-day mean annual percentage yield (APY). The baseline uses the previous 30-day mean. A second estimate gives 65% weight to the last quote and 35% to that mean.

The second estimate reduces mean absolute error for all six eligible pools. For Aegis, the error falls from 1.380 to 1.060 percentage points across 536 overlapping windows. These windows do not provide independent tests.

**Credit risk.** The study uses fixed weights within each simulation. It has no historical portfolio backtest. The data lack the default and recovery records necessary for credit calibration. Disclosure grades do not determine default probabilities.

<details>
<summary>Data gaps and statistical checks</summary>

- Huma has no matching daily series. Its yield quote is from 26 November 2026. Its volatility input is the median yield standard deviation across the seven pools.
- Yuzu uses the Plasma pool as a proxy. Each available series supplies up to 90 recent daily quotes for the volatility calculation.
- Only Aegis and Yuzu have enough large daily deposit declines for the generalized Pareto fit. Deposit changes cannot identify a loss of the dollar peg.
- The Bayesian disclosure check uses a uniform prior and hypothetical observations. It does not change portfolio weights or default probabilities.

</details>

## Reproduce the results

The dashboard reads [saved results](data/scenarios.json). The commands below replace that file and the chart in this README. The experiment uses seed `1729` for training and `20261208` for evaluation. All scenarios use the same two seeds.

1. Install Python 3.12.
2. Install Node.js 22.
3. Open a terminal in the repository root.
4. On macOS or Linux, run these commands in sequence.

   ```sh
   python3.12 -m venv .venv
   . .venv/bin/activate
   python -m pip install -r research/requirements.txt
   python research/model.py
   python research/tail_chart.py
   python -m unittest discover -s research
   npm test
   ```

The Python model calls Node.js to apply the same [basket rules](assets/basket.js) as the browser. The [chart script](research/tail_chart.py) checks the plotted returns against the saved results.

The [test workflow](.github/workflows/tests.yml) runs both test suites. The [Python tests](research/test_model.py) check the optimizer, simulated defaults, capital, liquidity and loss contributions. The [JavaScript tests](tests/basket.test.mjs) check eligibility, weights, yields, recovery and withdrawals.

<details>
<summary>Optional data import and paper build</summary>

The saved CSV contains all the daily data for this study. The [import script](research/import_history.py) replaces that CSV. It requires seven archived DeFiLlama responses. The `POOLS` table gives the product and pool identifiers. Each file name must use the format `gb-PRODUCT.json`, for example, `gb-aegis.json`.

```sh
python research/import_history.py /path/to/archive
```

To build the [paper](paper/glass-box.tex) from its LaTeX source, use Tectonic.

```sh
tectonic paper/glass-box.tex
```

</details>

## Scope and license

The dashboard displays simulation results. It does not hold funds or execute trades. The [audit brief](vault/AUDIT.md) lists the separate [vault prototype](vault/programs/gb-vault/src/lib.rs) as undeployed and unaudited. The site tests exclude the vault.

This independent study has no affiliation with Accountable, RockawayX or the issuers. The repository includes the [MIT license](LICENSE) and the [Chart.js license](assets/vendor/chart.js-LICENSE.md).
