# gbUSD vault: audit brief (v2)

Scope: `programs/gb-vault/src/lib.rs` (one Anchor program, about 770 lines). Tests in `tests/gb-vault.ts` are context, not scope.
Status: not deployed anywhere, not audited. Program ID reserved: `4Uf5K78j3U94qPGdwvZ4qtRne5VDNVrwCLox9VX8H21Q`.

## Build and test

Toolchain used: Solana CLI 4.4.2, anchor-cli 0.31.1 (anchor-lang / anchor-spl resolve to 0.31.3), Node 22.

```bash
npm install
npm test                 # builds with --features short-timelock, then 18 tests on a local validator
cargo test -p gb-vault   # 4 unit tests on the share maths
anchor build             # the real build: minimum timelock is one day
```

The `short-timelock` feature drops the minimum timelock from 1 day to 1 second, only so the tests can wait it out. A deployed build must not have it. Please check that nothing else changes under that feature.

## What the program is meant to do

A USDC vault. Depositors get gbUSD shares. A manager may move USDC only to holdings listed on-chain (the "mandate"), each with a cap as a share of total assets. The rules a rating agency checks off-chain are enforced by code.

| Role | Can do |
|---|---|
| manager | propose holdings, allocate to a holding, seed own stake, pause, cancel a pending change |
| guardian | pause and unpause, cancel a pending change, set any holding's cap to 0 |
| value_feed | report each holding's value; may lower freely, may raise only at `max_apr_bps` a year |
| anyone | deposit, withdraw, queue or cancel or claim own withdrawal, repay a holding, execute a pending change after its timelock, accrue the fee |

The manager, guardian and value feed must be three different keys (checked at `initialize`).

## Invariants we want to hold

1. USDC leaves the reserve only to a user burning shares (`withdraw`, `claim_withdraw`) or to `holdings[i].destination` (`allocate`).
2. After `allocate`: reserve ≥ `liquidity_floor_bps` of total assets, reserve ≥ the value of all queued shares, and the holding ≤ `cap_bps` of total.
3. An instant `withdraw` can only use cash not already owed to the queue.
4. Adding a holding, changing a destination or raising a cap waits at least `timelock_secs` (≥ 1 day). Cutting a cap is immediate.
5. Only the guardian can unpause.
6. No holder gets more than their share of total assets (rounding favours the vault), and never less than the `min_assets` they set.
7. The first depositor cannot inflate the share price (virtual shares, `VIRTUAL = 1e6`).
8. Manager stake shares can never leave `stake`; queued shares can leave `escrow` only by burn on claim or return to their owner on cancel.
9. A reported holding value never rises faster than `max_apr_bps` a year (ceiling 50%).
10. The fee is at most 2% a year, charged on outside holders only.

## What changed from v1, and where it came from

| Change | Modelled on | Fixes |
|---|---|---|
| Value reports may rise only at `max_apr_bps` a year; falls are unlimited | Morpho Vault V2 `maxRate` | a bad feed inflating the share price in one step |
| Withdrawal queue: `request_withdraw`, `claim_withdraw`, `cancel_withdraw`; queued cash comes first | ERC-7540 async redemptions; Maple's FIFO queue | runs on the reserve; v1 simply failed |
| `min_assets` on every payout | Yearn V3 `max_loss` | a holder paid less than expected after a value cut |
| `repay` lowers the holding value as the cash arrives | — | v1 counted returned money twice |
| Minimum timelock of 1 day | Morpho timelocks (0–3 weeks, per function) | v1 allowed a 0-second timelock |
| Manager ≠ guardian ≠ value feed | Morpho V2 separate, non-inheriting roles | one key holding every power |
| Fee not charged on the manager's stake; fee time not lost to rounding | — | v1 fee quirks |

## Trust assumptions (please judge them)

- **The value feed is still trusted, but bounded.** It can mark a holding down to zero at once; that is a loss to holders, not a transfer to anyone. It can mark up only slowly.
- **Feed plus manager collusion.** A destination change needs `holding.value == 0`, and the feed can report 0. The timelock (≥ 1 day) and guardian cancel are the defence. Is that enough?
- **The guardian is trusted to act in time.** Separate keys are enforced; separate people are not.

## Known gaps still open — confirm, rank and suggest fixes

1. **Cash sent outside the program.** Money sent straight to the reserve, not through `repay`, is still double-counted until the feed lowers the holding.
2. **Sharing out a value cut.** A user who sees a value cut coming could queue first. Claims are priced at claim time, so the loss is shared, but check for ordering games between `report_values`, `withdraw` and `claim_withdraw`.
3. **No first-in-first-out order.** The queue is a pool, not first-in-first-out: any queued holder can claim when cash allows. Can one holder starve others?
4. **Stale values when everything is zero.** `values_fresh` returns true when every holding value is 0.
5. **One request per holder.** Each holder has one open request (PDA `["request", vault, user]`). Requests are not transferable.
6. **Any SPL mint.** `usdc_mint` is any SPL mint, not pinned to real USDC; Token-2022 is not supported.
7. **No absolute caps.** There is no per-holding cap in USDC; Kamino and Morpho both have one.
8. **Locked stake isn't first-loss.** Manager stake is locked forever, but losses are shared pro rata, not taken from the stake first.
9. **Upgrade authority.** On mainnet this should be a multisig behind a timelock, or burned. Nothing in the program enforces that.

## What to look for beyond the list

Missing signer or owner checks, PDA seed or bump mistakes, account substitution (fake reserve, share mint, escrow, request), rounding direction, overflow, CPI ordering, `close` on the request account, and whether `Vault::INIT_SPACE` covers 8 holdings plus a pending change.
