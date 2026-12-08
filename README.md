# Glass Box Yield

[![Tests](https://github.com/harsh-github007/Glass-Box-Yield/actions/workflows/tests.yml/badge.svg)](https://github.com/harsh-github007/Glass-Box-Yield/actions/workflows/tests.yml)

Research on on-chain US-dollar yield products, built on the [Protocol Transparency Ratings](https://www.accountable.capital/ratings) (PTR). The ratings score how much each product's reserve dashboard discloses. This site turns them into three things:

1. **A new instrument**, the Glass Box Dollar Basket: a rules-based basket of the better-disclosed products.
2. **An investment guide** to building the basket yourself and earning its yield.
3. **A protocol proposal**, the Glass Box Vault: a vault token designed to close every gap the full reports found, with a costed build plan.

**Live site:** https://harsh-github007.github.io/Glass-Box-Yield/

![Overview page with headline figures and the yield-against-disclosure chart](assets/screenshot.png)

## In one minute

| Question | Answer (data as of 8 Dec 2026) |
|---|---|
| How many products are rated? | 37 dashboards: 2 full ratings (Huma A, Tori BBB), 29 indicative, 6 not rated |
| What does the basket hold? | 8 products graded B or better, with at least $20M deposited and a published yield, plus 10% in Treasury bills |
| What does it earn? | 9.66% a year (30-day average), 5.4 points over the 3-month Treasury bill (4.23%) |
| How spread out is it? | No holding above 20%; as spread out as 7 equal holdings |
| What would the vault cost to build? | Roughly $290K to $900K to launch, by the site's estimates; it needs $20M to $50M in deposits for its fee to cover running costs |

## Pages

| Page | What it shows |
|---|---|
| [Overview](index.html) | Headline figures, yield against disclosure for every product, four findings |
| [Ratings](ratings.html) | All 37 dashboards: grade, score, deposits, 30-day yield, spread over Treasury bills, and whether each is in the basket. Filter and sort |
| [Reports](reports.html) | The two full ratings compared across nine dimensions, the gate that capped Tori at BBB, and what each dashboard leaves out |
| [The basket](instrument.html) | Holdings, term sheet, exit rules and risks. Change the five rules and the basket rebalances |
| [Protocol proposal](proposal.html) | The Glass Box Vault: design, a fix for each gap in the reports, target scores, fees, build cost and roadmap |
| [Investment guide](guide.html) | Three model portfolios, an income calculator, step-by-step build and a pre-deposit checklist |
| [Method](method.html) | Sources, formulas and limits |

![The basket page: holdings, weights and yield](assets/screenshot-basket.png)

![The protocol proposal: target score, yield after fees and buffer](assets/screenshot-proposal.png)

![The investment guide: three model portfolios](assets/screenshot-guide.png)

## How the basket is built

All rules are in [`assets/basket.js`](assets/basket.js) and tested in [`tests/basket.test.mjs`](tests/basket.test.mjs).

| Step | Rule |
|---|---|
| Who gets in | Grade B or better (indicative ranges use their lower end), deposits of at least $20M, a published 30-day yield |
| Disclosure points | The published composite for a full rating; the band midpoint for an indicative grade (B = 1.45, C = 0.60) |
| Score | Disclosure points × confidence (1 for a full rating, 0.5 for indicative) × √deposits |
| Weights | Proportional to score, capped at 20% each, after setting aside a 10% Treasury-bill sleeve |
| Yield | Weight × 30-day yield, plus the sleeve at the Treasury-bill rate |

## Data

- [`data/protocols.json`](data/protocols.json): every dashboard with grade, score, deposits, grading date, 30-day yield and the source of each yield.
- [`data/reports.json`](data/reports.json): the nine dimension scores and the main gaps from the two full reports, summarised.

Sources: Protocol Transparency Ratings and the Huma PST and Tori trUSD reports (accountable.capital, captured 8 Dec 2026); 30-day yields from DefiLlama's yield pools, and for Huma PST from rwa.xyz; the 3-month Treasury bill from FRED (series DTB3). Products with no public yield are left out rather than estimated.

## Running it

```bash
python -m http.server 8000    # then open http://localhost:8000
npm test                      # basket rules tests (Node 18+)
```

There is no build step: static HTML, CSS and JavaScript, with [Chart.js](https://www.chartjs.org/) committed to `assets/vendor/`.

## Disclaimer

Research and education only, not investment advice. A disclosure grade measures what a dashboard shows, not whether a product is safe. This project is not affiliated with Accountable, RockawayX or any issuer. The Glass Box Vault is a design study: nothing has been built, audited or rated, and its target scores are the author's estimates.
