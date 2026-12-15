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
5. Select **Run a stress test**.

The site uses static HTML, CSS and JavaScript. The repository includes [Chart.js](assets/vendor/chart.umd.js). The dashboard needs no build step or wallet.

## Example of a product failure

1. Open [Basket](http://127.0.0.1:8183/instrument.html#stress).
2. Select **No stress** to check the initial annual yield of 9.66%.
3. Select **Huma** under **Failed exposure**.
4. Set **Recovery** to 60%.
5. Set **Immediate withdrawals** to 25%.
6. Compare the result with the Treasury benchmark.
7. Select **Export CSV** to get the results for each product.

| Measure | Model result |
| --- | ---: |
| Huma weight | 20.00% |
| Income from the other products and bills | 8.12% |
| Principal loss | 8.00% |
| One-year net return | 0.12% |
| Treasury benchmark | 4.23% |
| Recovery necessary to match the benchmark | 80.6% |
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
| [Vault](proposal.html) | Design assumptions, fees and estimated costs |
| [Guide](guide.html) | Three example portfolios and an income calculator |
| [Method](method.html) | Sources, formulas and limits |

## Sources and limits

The [product file](data/protocols.json) contains two full ratings, 29 indicative ratings and six products without a rating. The [report file](data/reports.json) contains the two full assessments. The source is [Protocol Transparency Ratings](https://www.accountable.capital/ratings).

The data use 30-day average annual yields from DefiLlama and rwa.xyz. The model uses the [FRED DTB3 series](https://fred.stlouisfed.org/series/DTB3) as a benchmark. It treats the quoted bill rate as an annual yield approximation. The rates are historical.

A disclosure grade describes the information available to the public. It does not establish solvency. The stress tests use hypothetical events. They do not estimate default probabilities. This independent study has no affiliation with Accountable, RockawayX or the issuers.

The [vault prototype](vault/programs/gb-vault/src/lib.rs) is separate from the website. The [project brief](vault/AUDIT.md) lists it as undeployed and unaudited.

## Verification

1. Install Node.js 18 or a later version.
2. Open a second terminal in the repository directory.
3. Use `npm test` to check the website calculations.
4. Push **Ctrl+C** in the first terminal to stop the server.

The tests cover the snapshot, eligibility, allocation limits, income calculations, recovery and withdrawal gaps. They do not test the vault program.
