# gbUSD vault: audit brief (v3.1)

Scope: `programs/gb-vault/src/lib.rs` (one Anchor program). Tests in `tests/gb-vault.ts` are context, not scope.
Status: not deployed anywhere, not audited. Program ID reserved: `4Uf5K78j3U94qPGdwvZ4qtRne5VDNVrwCLox9VX8H21Q`.

v3 answered the first outside review of v2. v3.1 answers the re-audit of v3. Both sets of findings, and what was done about each, are listed below.

## Build and test

Toolchain used: Solana CLI 4.4.2, anchor-cli 0.31.1 (anchor-lang / anchor-spl resolve to 0.31.3), Node 22 or later.
Run everything from inside the `vault` folder.

```bash
npm install
npm test                                  # test build, then the on-chain tests on a local validator
cargo test -p gb-vault --features any-mint  # unit tests on share maths, loss waterfall, fees, freshness
npx tsc --noEmit -p .                     # type-check the tests
anchor build                              # the real build: mainnet USDC pinned, 7-day minimum timelock
anchor build -- --features devnet         # devnet build: Circle's devnet USDC pinned
```

Two features exist only for local tests and must never be deployed: `short-timelock` (minimum timelock 1 second instead of 7 days) and `any-mint` (any 6-decimal mint instead of the pinned USDC). Please check nothing else changes under them.

## What the program is meant to do

A USDC vault. Depositors get gbUSD shares. A manager may move USDC only to holdings listed on-chain (the "mandate"), each with a cap. The manager's own money sits as junior capital that takes losses first.

| Role | Can do |
|---|---|
| manager | propose holdings, allocate, fund or withdraw junior capital, claim the fee, pause, cancel a pending change |
| guardian | pause and resume, freeze a holding, cancel a pending change |
| value_feed | report values: down freely, up only at `max_apr_bps` a year since that holding's last mark |
| manager + value_feed together | book cash sent straight to the reserve against a named holding (`reconcile_receipt`) |
| value_feed + guardian together | restore a written-down value, never above principal plus written-off claim (`recover_value`) |
| manager + guardian together | write a frozen holding off (`write_off`), or give up a written-off claim for good (`abandon_claim`) |
| anyone | deposit, withdraw, join or leave the queue, process the head of the queue, repay a holding, execute a pending change, accrue the fee |

## Invariants

1. `reserve.amount ≥ cash` always. Only booked `cash` counts toward value; every transfer in or out is checked against the reserve's actual balance change.
2. Total = `cash` + Σ `holding.value`. Holders' assets = total − `junior_capital` − `fee_owed` (floored at zero).
3. USDC leaves the reserve only to a holder burning shares, to the manager (junior capital or fee, within limits), or to `holdings[i].destination`, which may not be any account the vault owns.
4. After `allocate`: cash ≥ the liquidity floor, cash ≥ what the queue is owed, the holding's max(value, principal) ≤ its cap, and junior capital ≥ 2% of holders' assets.
5. A destination changes only when that holding has no principal, no value and no written-off claim outstanding.
6. Freezing cancels any pending change to that holding. A frozen holding can be unfrozen only by a proposal made after the freeze and waited out in full.
7. Losses fall on junior capital, then on the unpaid fee, then on holders. Recoveries refill junior capital first, up to `junior_deposited`.
8. No exit pays more than the holder's plain pro-rata share of holders' assets. While any open position's mark is stale, exits value it at zero, and that haircut runs through the loss waterfall (junior capital, then unpaid fee, then holders).
12. Only the value feed (alone, within the growth limit) or the feed and guardian together (`recover_value`) can make a mark fresh. Cash flows restart the growth clock but never refresh a mark, except the first allocation into an empty holding, where the new cash is the whole position.
13. The fee is paid only on fresh values, from cash not owed to the queue and above the liquidity floor.
9. The queue is first in, first out. Only the head can be paid, part-paid or returned. Payment goes only to the request owner.
10. The fee is charged on holders' assets for the time they were there: it is brought up to date before every change to supply or values, and the rounding remainder is carried forward.
11. Launch terms: USDC mint pinned; timelock ≥ 7 days; fee ≤ 0.5%; liquidity floor ≥ 10%; value growth ceiling ≤ 50% a year; three different role keys.

## Review findings on v2, and what v3 does

| Priority | Finding | v3 |
|---|---|---|
| P0 | `allocate` could name the reserve itself; a self-transfer is a no-op but the holding value rose | **Fixed.** Destinations may not be any vault-owned account (checked at proposal and at allocation, including the token account's owner). Every payout checks the reserve really fell by the amount. |
| P0 | Cash sent straight to the reserve counted on top of the holding's mark | **Fixed.** Value uses the booked `cash` ledger, not the reserve balance. Unsolicited cash counts only after `reconcile_receipt` books it against a named holding, with manager and value feed both signing. |
| P0 | A zero mark was taken as proof a position was wound down | **Fixed.** Holdings track `principal` separately. A destination changes only when principal and value are both zero. Principal leaves only by repayment or a manager-plus-guardian write-off. |
| P0 | No proof the vault owns the resulting position (no receipt token, no venue adapter) | **Open.** This needs one adapter per venue, which is integration work for each holding. Exposure limits now use principal as well as marks. See open gaps. |
| P1 | A pending change could undo a guardian freeze; the deposit pause left `allocate` open | **Fixed.** Explicit `frozen` state; freezing or cutting a cap cancels pending changes for that holding; unfreezing needs a fresh, full timelock. Separate deposit and allocation pauses; exits and repayments never pause. |
| P1 | Share maths priced shares above pro rata after a loss; no first-loss buffer | **Fixed.** `redeem` never pays above plain pro rata (unit-tested with sequential exits after a write-down). Junior capital is booked separately, takes losses first, must be ≥ 2% of holders' assets, and is refilled first on recovery. |
| P1 | One vault-wide report time; zero marks could not recover; all-zero marks skipped freshness; stale marks froze exits; no `min_shares` | **Fixed.** Per-holding `marked_at`, reset on every cash flow. Recovery needs feed and guardian, capped at principal. Freshness covers every open position. Exits continue on stale marks, valuing them at zero. `deposit` takes `min_shares`. |
| P1 | Fee used today's supply for the whole period; fractional fee lost; test only checked a timestamp | **Fixed.** Fee is a USDC liability, checkpointed before every supply or value change, with the remainder carried. Unit test: ten small checkpoints equal one large one, and a later deposit is not charged for earlier time. On-chain test checks the fee is owed and paid. |
| P2 | All-or-nothing, unordered queue could strand a large request | **Fixed.** First in, first out by ticket, partial fills, anyone may process the head, each request carries the holder's minimum price (shares go back if the price is below it). |
| Launch | Any mint, 1-day timelock, caller-chosen fee and floor | **Fixed** in code: mint pinned, 7-day minimum, fee ≤ 0.5%, floor ≥ 10%. Deposit cap stays a parameter. |
| Launch | Proposal named ERC-4626 | **Fixed** on the site: Solana, SPL shares, same deposit and redeem logic as ERC-4626. |
| Launch | Launch yield not stated | **Fixed** on the site: about 6.2% before fee and 5.7% after, for 20% Huma, 20% Tori, 60% Treasury bills at published rates. |
| Tooling | `tsc --noEmit` failed without Node types | **Fixed.** `@types/node` declared; `"node"` added to `tsconfig.json` types. |

## Re-audit findings on v3, and what v3.1 does

| Priority | Finding | v3.1 |
|---|---|---|
| P0 | Still no proof the vault owns what it books; a write-off cleared the claim from the ledger | **Partly fixed.** A write-off now moves principal to `written_off`, kept per holding; later receipts settle it first and `recover_value` can bring it back. A holding cannot be re-pointed while a claim is open, unless the manager and guardian give it up with `abandon_claim`, which is recorded. **Proof of ownership is still open:** it needs a venue adapter per holding (open gap 1). |
| P1 | `repay` refreshed the mark on the whole remaining position | **Fixed.** Separate `marked_at` (freshness) and `growth_from` (growth-limit clock). Repayments and allocations restart only the growth clock. Unit test: a repayment leaves the remainder stale. |
| P1 | Stale exits deducted the full junior and fee balances; `claim_fee` paid on stale values and ignored the floor | **Fixed.** The stale haircut goes through the waterfall: junior capital, then fee, then holders (unit-tested). `claim_fee` needs fresh values and pays only from cash above both the queue and the liquidity floor. |
| P1 | FIFO judged the minimum price on the full request, then rounded the partial fill; a worthless head stalled | **Fixed.** The fill and payout are worked out first and the minimum price is checked on those. A head worth nothing is returned to its owner and the queue moves on. A head is held back only when cash is short of one unit, which holds everyone equally. |
| Site | Live proposal still showed ERC-4626, 9.16% and "buffer not in code" | The site fixes were made locally but not yet pushed. The page now leads with the launch yield (5.67% after fees) and gives the full-basket 9.16% as the later figure. |

## Open gaps (please confirm, rank and suggest fixes)

1. **Venue adapters and receipts (blocks a real-money launch).** The program checks where money goes, not what comes back. Each holding needs an adapter that, in the same transaction, sends USDC through the venue's own program and receives a vault-owned receipt (a token or a claim account), then values and settles through it. This is per-venue integration work, not a change to this contract alone.
2. **Treasury-bill sleeve.** The liquidity floor counts only USDC. A tokenised T-bill sleeve with verified same-day redemption would need its own adapter.
3. **Off-chain pieces in the proposal.** Cross-chain custody, hourly independent pricing, the Proof of Solvency dashboard, the maturity ledger, transit balances, the stressed liquidity ladder, counterparty disclosure rules and the anniversary 5% cap are not in the program.
4. **Junior capital earns no yield.** It takes first loss and is refilled first, but gains above that go to holders. The manager is paid only by the fee. Is that the right trade?
5. **Exits on stale marks.** Valuing stale positions at zero protects those who stay, at the cost of those who leave. Holders set `min_assets` or `min_price` to protect themselves. Is a hard stop better?
6. **Queue head griefing.** A head request with an unreachable minimum price is returned, not stuck. A head request that is merely large is part-filled. Check for other ways to stall the head.
7. **No absolute per-holding caps in USDC**; caps are a share of total assets.
8. **Upgrade authority.** Should be a multisig behind a timelock, or burned. Not enforced by the program.
9. **Trusted roles.** Separate keys are enforced; separate people are not.

## What to look for beyond the list

Missing signer or owner checks, PDA seed or bump mistakes (requests are seeded by ticket number), account substitution, rounding direction, overflow, CPI ordering, `close` on request accounts mid-instruction, and whether `Vault::INIT_SPACE` covers 8 holdings plus a pending change.
