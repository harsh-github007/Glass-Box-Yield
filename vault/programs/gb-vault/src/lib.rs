//! Glass Box Vault (gbUSD): a USDC vault whose rules are enforced on-chain.
//!
//! Version 3, after the first outside review. What the program enforces:
//!
//! Books
//! - Cash ledger: the vault counts only cash it has booked (`cash`), never the
//!   raw reserve balance, so a transfer sent straight to the reserve cannot
//!   inflate the value per share. Such a receipt counts only once the manager
//!   and the value feed together book it against a named holding.
//! - Every transfer in or out is checked against the reserve's actual balance
//!   change, so a no-op transfer can never be booked as a real one.
//! - Each holding tracks two numbers: `principal` (cash sent out and not yet
//!   repaid or written off) and `value` (the latest mark). Exposure limits use
//!   the larger of the two.
//!
//! Mandate
//! - Money can only leave the reserve to a listed holding's destination, and
//!   only up to its cap. The destination may not be the reserve itself or any
//!   other account the vault owns.
//! - Adding a holding, changing its destination or raising its cap waits for
//!   the timelock (seven days in a real build). Cutting a cap applies at once,
//!   and cancels any pending increase for that holding.
//! - A destination can only change once nothing is outstanding there: no
//!   principal, no value. A zero mark alone is not enough.
//!
//! Guardian
//! - Freezing a holding sets its cap to zero, stops new money going in, and
//!   cancels any pending change to it. Only a fresh proposal, made after the
//!   freeze and waited out in full, can unfreeze it.
//! - Separate pauses for deposits and for new allocations. Either the manager
//!   or the guardian can pause; only the guardian can resume. Withdrawals,
//!   queue claims and repayments never pause.
//! - Writing off a frozen holding needs the manager and the guardian together.
//!
//! First-loss capital
//! - The manager's own money sits as junior capital, booked separately from
//!   holders' shares. Losses fall on it first, then on unpaid fees, and only
//!   then on holders. Recoveries refill junior capital first, up to what the
//!   manager put in.
//! - Junior capital must stay at least 2% of holders' assets for deposits and
//!   new allocations to go ahead, and for the manager to take any out.
//!
//! Values
//! - Each holding has its own report time. A reported value may fall by any
//!   amount, but may rise only at `max_apr_bps` a year since that holding's
//!   last mark; every cash flow resets the mark's clock.
//! - A rise beyond that (for example after a write-down) needs the value feed
//!   and the guardian together, and can never exceed the principal outstanding.
//! - Deposits and allocations stop while any open position's mark is stale.
//!   Exits never stop: while marks are stale, exits value stale positions at
//!   zero, so leavers cannot take more than their share.
//!
//! Exits
//! - Redemptions never pay more than a holder's plain pro-rata share.
//! - The withdrawal queue is first in, first out, with partial fills. Anyone
//!   can process the head of the queue, paid at the value per share at that
//!   moment, to the holder's own account. Each request carries the holder's
//!   minimum price; if the price is below it, the shares go back to the holder.
//! - Instant withdrawals and new allocations can only use cash not owed to the queue.
//!
//! Fees
//! - The management fee accrues as an amount owed in USDC on holders' assets,
//!   checkpointed before every change to supply or values, with the rounding
//!   remainder carried forward. It is paid in cash, after the queue.
//!
//! Launch terms
//! - The USDC mint is pinned (mainnet, or devnet with the `devnet` feature).
//! - Timelock at least seven days, fee at most 0.5% a year, liquidity floor at
//!   least 10%. The `short-timelock` and `any-mint` features exist only for the
//!   local tests and must never be deployed.
//!
//! This is a devnet prototype. It has not been audited. See AUDIT.md for what
//! it still does not do.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, MintTo, Token, TokenAccount, Transfer};

declare_id!("4Uf5K78j3U94qPGdwvZ4qtRne5VDNVrwCLox9VX8H21Q");

pub const MAX_HOLDINGS: usize = 8;
pub const BPS: u128 = 10_000;
pub const YEAR_SECS: u128 = 365 * 24 * 60 * 60;
/// Virtual shares and assets in the share price, against the first-depositor inflation attack.
pub const VIRTUAL: u128 = 1_000_000;
/// Junior capital must be at least this share of holders' assets.
pub const MIN_JUNIOR_BPS: u128 = 200;
pub const MAX_FEE_BPS: u16 = 50;
pub const MIN_LIQUIDITY_FLOOR_BPS: u16 = 1_000;
pub const MAX_APR_CEILING_BPS: u16 = 5_000;
/// Price scale for a queued request's minimum: USDC base units per 1,000,000 shares.
pub const PRICE_SCALE: u128 = 1_000_000;

#[cfg(not(feature = "short-timelock"))]
pub const MIN_TIMELOCK_SECS: i64 = 7 * 86_400;
#[cfg(feature = "short-timelock")]
pub const MIN_TIMELOCK_SECS: i64 = 1;

#[cfg(all(not(feature = "any-mint"), not(feature = "devnet")))]
pub const PINNED_USDC: Pubkey = anchor_lang::solana_program::pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
#[cfg(all(not(feature = "any-mint"), feature = "devnet"))]
pub const PINNED_USDC: Pubkey = anchor_lang::solana_program::pubkey!("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");

#[program]
pub mod gb_vault {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>, p: InitParams) -> Result<()> {
        #[cfg(not(feature = "any-mint"))]
        require_keys_eq!(ctx.accounts.usdc_mint.key(), PINNED_USDC, VaultError::WrongMint);
        require!(ctx.accounts.usdc_mint.decimals == 6, VaultError::WrongMint);
        require!(p.fee_bps <= MAX_FEE_BPS, VaultError::FeeTooHigh);
        require!(p.liquidity_floor_bps >= MIN_LIQUIDITY_FLOOR_BPS && p.liquidity_floor_bps as u128 <= BPS, VaultError::BadBps);
        require!(p.timelock_secs >= MIN_TIMELOCK_SECS, VaultError::TimelockTooShort);
        require!(p.max_staleness_secs > 0 && p.deposit_cap > 0, VaultError::BadParams);
        require!(p.max_apr_bps <= MAX_APR_CEILING_BPS, VaultError::AprTooHigh);
        let m = ctx.accounts.manager.key();
        require!(p.guardian != m && p.value_feed != m && p.guardian != p.value_feed, VaultError::RolesOverlap);
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        v.manager = m;
        v.guardian = p.guardian;
        v.value_feed = p.value_feed;
        v.usdc_mint = ctx.accounts.usdc_mint.key();
        v.share_mint = ctx.accounts.share_mint.key();
        v.reserve = ctx.accounts.reserve.key();
        v.escrow = ctx.accounts.escrow.key();
        v.fee_bps = p.fee_bps;
        v.liquidity_floor_bps = p.liquidity_floor_bps;
        v.max_apr_bps = p.max_apr_bps;
        v.timelock_secs = p.timelock_secs;
        v.max_staleness_secs = p.max_staleness_secs;
        v.deposit_cap = p.deposit_cap;
        v.last_fee_ts = now;
        v.bump = ctx.bumps.vault;
        emit!(VaultCreated { vault: v.key(), manager: v.manager, guardian: v.guardian, value_feed: v.value_feed,
            fee_bps: v.fee_bps, liquidity_floor_bps: v.liquidity_floor_bps, timelock_secs: v.timelock_secs, deposit_cap: v.deposit_cap });
        Ok(())
    }

    // -------------------------------------------------------------- holders

    /// Deposit USDC for gbUSD shares. `min_shares` protects the quoted price.
    pub fn deposit(ctx: Context<Deposit>, amount: u64, min_shares: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        require!(!v.deposits_paused, VaultError::Paused);
        require!(v.values_fresh(now), VaultError::StaleValues);
        v.checkpoint_fee(now)?;
        let senior = v.senior(v.accounted_total()?);
        let after = senior as u128 + amount as u128;
        require!(after <= v.deposit_cap as u128, VaultError::DepositCap);
        require!(v.junior_capital as u128 * BPS >= MIN_JUNIOR_BPS * after, VaultError::JuniorTooThin);
        let shares = to_shares(amount, senior, ctx.accounts.share_mint.supply)?;
        require!(shares > 0, VaultError::ZeroAmount);
        require!(shares >= min_shares, VaultError::Slippage);

        let before = ctx.accounts.reserve.amount;
        token::transfer(CpiContext::new(ctx.accounts.token_program.to_account_info(), Transfer {
            from: ctx.accounts.user_usdc.to_account_info(),
            to: ctx.accounts.reserve.to_account_info(),
            authority: ctx.accounts.user.to_account_info(),
        }), amount)?;
        expect_credit(&mut ctx.accounts.reserve, before, amount)?;
        ctx.accounts.vault.cash = add(ctx.accounts.vault.cash, amount)?;
        mint_shares(&ctx.accounts.vault, &ctx.accounts.share_mint, &ctx.accounts.user_shares.to_account_info(),
            &ctx.accounts.token_program, shares)?;
        emit!(Deposited { user: ctx.accounts.user.key(), assets: amount, shares });
        Ok(())
    }

    /// Burn shares for USDC at once, from cash not owed to the queue.
    pub fn withdraw(ctx: Context<Withdraw>, shares: u64, min_assets: u64) -> Result<()> {
        require!(shares > 0, VaultError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let supply = ctx.accounts.share_mint.supply;
        let v = &mut ctx.accounts.vault;
        v.checkpoint_fee(now)?;
        let senior = v.exit_senior(now)?;
        let assets = redeem(shares, senior, supply)?;
        require!(assets > 0 && assets >= min_assets, VaultError::Slippage);
        let owed = redeem(v.queued_shares, senior, supply)?;
        require!(assets as u128 + owed as u128 <= v.cash as u128, VaultError::NotEnoughLiquidity);
        v.cash -= assets;

        token::burn(CpiContext::new(ctx.accounts.token_program.to_account_info(), Burn {
            mint: ctx.accounts.share_mint.to_account_info(),
            from: ctx.accounts.user_shares.to_account_info(),
            authority: ctx.accounts.user.to_account_info(),
        }), shares)?;
        pay_out(&ctx.accounts.vault, &mut ctx.accounts.reserve, &ctx.accounts.user_usdc.to_account_info(),
            &ctx.accounts.token_program, assets)?;
        emit!(Withdrawn { user: ctx.accounts.user.key(), assets, shares });
        Ok(())
    }

    /// Join the back of the withdrawal queue. The shares move to escrow and keep
    /// their value until paid. `min_price` is the lowest acceptable payout, in
    /// USDC base units per 1,000,000 shares.
    pub fn request_withdraw(ctx: Context<RequestWithdraw>, shares: u64, min_price: u64) -> Result<()> {
        require!(shares > 0, VaultError::ZeroAmount);
        token::transfer(CpiContext::new(ctx.accounts.token_program.to_account_info(), Transfer {
            from: ctx.accounts.user_shares.to_account_info(),
            to: ctx.accounts.escrow.to_account_info(),
            authority: ctx.accounts.user.to_account_info(),
        }), shares)?;
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        let r = &mut ctx.accounts.request;
        r.owner = ctx.accounts.user.key();
        r.vault = v.key();
        r.ticket = v.queue_next;
        r.shares = shares;
        r.min_price = min_price;
        r.requested_at = now;
        r.bump = ctx.bumps.request;
        v.queue_next += 1;
        v.queued_shares = add(v.queued_shares, shares)?;
        emit!(WithdrawRequested { user: r.owner, ticket: r.ticket, shares, queued_shares: v.queued_shares });
        Ok(())
    }

    /// Pay the head of the queue as far as cash allows. Anyone may call this;
    /// the money goes only to the request's owner. If the price is below the
    /// owner's minimum, the shares go back to the owner instead.
    pub fn claim_next(ctx: Context<ClaimNext>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let supply = ctx.accounts.share_mint.supply;
        let remaining = ctx.accounts.request.shares;
        require!(remaining > 0, VaultError::RequestClosed);
        let v = &mut ctx.accounts.vault;
        v.checkpoint_fee(now)?;
        let senior = v.exit_senior(now)?;
        let full = redeem(remaining, senior, supply)?;
        let cash = v.cash;
        // Work out the actual fill and payout first, then judge the price on those.
        let (fill, assets) = if full <= cash {
            (remaining, full)
        } else {
            let fill = (remaining as u128 * cash as u128 / full as u128) as u64;
            (fill, redeem(fill, senior, supply)?.min(cash))
        };
        // Nothing to pay because the shares are worth nothing: return them rather than stall the queue.
        let worthless = full == 0;
        if !worthless {
            // Cash short of even one unit of the request: wait for cash, which blocks everyone equally.
            require!(fill > 0 && assets > 0, VaultError::NotEnoughLiquidity);
        }
        let price_ok = !worthless
            && assets as u128 * PRICE_SCALE >= ctx.accounts.request.min_price as u128 * fill as u128;

        if !price_ok {
            // Below the holder's floor, or worth nothing: give the shares back and move the queue on.
            v.queued_shares -= remaining;
            v.queue_head += 1;
            let seeds = v.seeds();
            token::transfer(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), Transfer {
                from: ctx.accounts.escrow.to_account_info(),
                to: ctx.accounts.owner_shares.to_account_info(),
                authority: ctx.accounts.vault.to_account_info(),
            }, &[&signer(&seeds)]), remaining)?;
            ctx.accounts.request.close(ctx.accounts.owner.to_account_info())?;
            emit!(WithdrawReturned { user: ctx.accounts.owner.key(), shares: remaining });
            return Ok(());
        }

        v.cash -= assets;
        v.queued_shares -= fill;
        let done = fill == remaining;
        if done { v.queue_head += 1; }

        let seeds = v.seeds();
        token::burn(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), Burn {
            mint: ctx.accounts.share_mint.to_account_info(),
            from: ctx.accounts.escrow.to_account_info(),
            authority: ctx.accounts.vault.to_account_info(),
        }, &[&signer(&seeds)]), fill)?;
        pay_out(&ctx.accounts.vault, &mut ctx.accounts.reserve, &ctx.accounts.owner_usdc.to_account_info(),
            &ctx.accounts.token_program, assets)?;
        let r = &mut ctx.accounts.request;
        r.shares -= fill;
        emit!(WithdrawClaimed { user: r.owner, ticket: r.ticket, assets, shares: fill, remaining: r.shares,
            waited_secs: now - r.requested_at });
        if done { ctx.accounts.request.close(ctx.accounts.owner.to_account_info())?; }
        Ok(())
    }

    /// Take back what is left of a queued request. A request at the head is
    /// closed at once; one further back is emptied and closed when the queue reaches it.
    pub fn cancel_withdraw(ctx: Context<CancelWithdraw>) -> Result<()> {
        let shares = ctx.accounts.request.shares;
        require!(shares > 0, VaultError::RequestClosed);
        let v = &mut ctx.accounts.vault;
        v.queued_shares -= shares;
        let at_head = ctx.accounts.request.ticket == v.queue_head;
        if at_head { v.queue_head += 1; }
        let seeds = v.seeds();
        token::transfer(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), Transfer {
            from: ctx.accounts.escrow.to_account_info(),
            to: ctx.accounts.user_shares.to_account_info(),
            authority: ctx.accounts.vault.to_account_info(),
        }, &[&signer(&seeds)]), shares)?;
        ctx.accounts.request.shares = 0;
        emit!(WithdrawCancelled { user: ctx.accounts.user.key(), ticket: ctx.accounts.request.ticket, shares });
        if at_head { ctx.accounts.request.close(ctx.accounts.user.to_account_info())?; }
        Ok(())
    }

    /// Move the queue past an emptied (cancelled) request. Anyone may call this.
    pub fn skip_closed(ctx: Context<SkipClosed>) -> Result<()> {
        require!(ctx.accounts.request.shares == 0, VaultError::RequestOpen);
        ctx.accounts.vault.queue_head += 1;
        ctx.accounts.request.close(ctx.accounts.owner.to_account_info())?;
        Ok(())
    }

    // -------------------------------------------------------------- cash coming back

    /// Money coming back from a holding, paid through the program. The holding's
    /// principal and value fall by the amount; anything above the value is a gain.
    pub fn repay(ctx: Context<Repay>, index: u8, amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let i = index as usize;
        require!(i < ctx.accounts.vault.holdings.len(), VaultError::BadIndex);
        let before = ctx.accounts.reserve.amount;
        token::transfer(CpiContext::new(ctx.accounts.token_program.to_account_info(), Transfer {
            from: ctx.accounts.payer_usdc.to_account_info(),
            to: ctx.accounts.reserve.to_account_info(),
            authority: ctx.accounts.payer.to_account_info(),
        }), amount)?;
        expect_credit(&mut ctx.accounts.reserve, before, amount)?;
        ctx.accounts.vault.book_receipt(i, amount, now)?;
        let h = &ctx.accounts.vault.holdings[i];
        emit!(Repaid { index, amount, holding_value: h.value, principal: h.principal });
        Ok(())
    }

    /// Book cash that an issuer sent straight to the reserve against a named
    /// holding. Needs the manager and the value feed together, and real unbooked cash.
    pub fn reconcile_receipt(ctx: Context<Reconcile>, index: u8, amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let i = index as usize;
        let reserve = ctx.accounts.reserve.amount;
        let v = &mut ctx.accounts.vault;
        require!(i < v.holdings.len(), VaultError::BadIndex);
        let unbooked = reserve.checked_sub(v.cash).ok_or(VaultError::MathOverflow)?;
        require!(amount <= unbooked, VaultError::NoUnbookedCash);
        v.book_receipt(i, amount, now)?;
        emit!(Repaid { index, amount, holding_value: v.holdings[i].value, principal: v.holdings[i].principal });
        Ok(())
    }

    // -------------------------------------------------------------- manager's first-loss capital

    /// The manager adds junior capital, which takes losses before holders.
    pub fn fund_junior(ctx: Context<JuniorFunds>, amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        ctx.accounts.vault.checkpoint_fee(now)?;
        let before = ctx.accounts.reserve.amount;
        token::transfer(CpiContext::new(ctx.accounts.token_program.to_account_info(), Transfer {
            from: ctx.accounts.manager_usdc.to_account_info(),
            to: ctx.accounts.reserve.to_account_info(),
            authority: ctx.accounts.manager.to_account_info(),
        }), amount)?;
        expect_credit(&mut ctx.accounts.reserve, before, amount)?;
        let v = &mut ctx.accounts.vault;
        v.cash = add(v.cash, amount)?;
        v.junior_capital = add(v.junior_capital, amount)?;
        v.junior_deposited = add(v.junior_deposited, amount)?;
        emit!(JuniorChanged { junior_capital: v.junior_capital, junior_deposited: v.junior_deposited });
        Ok(())
    }

    /// The manager takes junior capital out, only while at least 2% stays behind.
    pub fn withdraw_junior(ctx: Context<JuniorFunds>, amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let supply = ctx.accounts.share_mint.supply;
        let v = &mut ctx.accounts.vault;
        require!(v.values_fresh(now), VaultError::StaleValues);
        v.checkpoint_fee(now)?;
        require!(amount <= v.junior_capital, VaultError::JuniorTooThin);
        let total = v.accounted_total()?;
        let senior = v.senior(total);
        let left = (v.junior_capital - amount) as u128;
        require!(left * BPS >= MIN_JUNIOR_BPS * senior as u128, VaultError::JuniorTooThin);
        let owed = redeem(v.queued_shares, senior, supply)?;
        require!(amount as u128 + owed as u128 <= v.cash as u128, VaultError::QueueFirst);
        let cash_after = (v.cash - amount) as u128;
        require!(cash_after * BPS >= v.liquidity_floor_bps as u128 * (total - amount) as u128, VaultError::LiquidityFloor);
        v.cash -= amount;
        v.junior_capital -= amount;
        v.junior_deposited = v.junior_deposited.saturating_sub(amount);
        pay_out(&ctx.accounts.vault, &mut ctx.accounts.reserve, &ctx.accounts.manager_usdc.to_account_info(),
            &ctx.accounts.token_program, amount)?;
        let v = &ctx.accounts.vault;
        emit!(JuniorChanged { junior_capital: v.junior_capital, junior_deposited: v.junior_deposited });
        Ok(())
    }

    /// Bring the fee owed up to date. Anyone may call this.
    pub fn accrue_fee(ctx: Context<Crank>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        ctx.accounts.vault.checkpoint_fee(now)?;
        emit!(FeeAccrued { fee_owed: ctx.accounts.vault.fee_owed });
        Ok(())
    }

    /// Pay the fee owed to the manager in cash. Only on fresh values, and only
    /// from cash not owed to the queue and above the liquidity floor.
    pub fn claim_fee(ctx: Context<JuniorFunds>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let supply = ctx.accounts.share_mint.supply;
        let v = &mut ctx.accounts.vault;
        require!(v.values_fresh(now), VaultError::StaleValues);
        v.checkpoint_fee(now)?;
        let total = v.accounted_total()?;
        let owed = redeem(v.queued_shares, v.senior(total), supply)?;
        let after_queue = v.cash.saturating_sub(owed);
        // Largest a with (cash - a) >= floor x (total - a).
        let floor = v.liquidity_floor_bps as u128;
        let above_floor = if floor >= BPS { 0 } else {
            ((v.cash as u128 * BPS).saturating_sub(floor * total as u128) / (BPS - floor)) as u64
        };
        let amount = v.fee_owed.min(after_queue).min(above_floor);
        require!(amount > 0, VaultError::ZeroAmount);
        v.fee_owed -= amount;
        v.cash -= amount;
        pay_out(&ctx.accounts.vault, &mut ctx.accounts.reserve, &ctx.accounts.manager_usdc.to_account_info(),
            &ctx.accounts.token_program, amount)?;
        emit!(FeePaid { amount, fee_owed: ctx.accounts.vault.fee_owed });
        Ok(())
    }

    // -------------------------------------------------------------- mandate

    /// Propose adding or changing a holding. Loosening waits for the timelock.
    /// Cutting the cap of an existing holding, same destination, applies at once
    /// and cancels any pending change to that holding.
    pub fn propose_holding(ctx: Context<ManagerOnly>, index: u8, name: [u8; 16], destination: Pubkey, cap_bps: u16) -> Result<()> {
        require!(cap_bps as u128 <= BPS, VaultError::BadBps);
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        require!(v.is_outside(destination), VaultError::ReserveAlias);
        let i = index as usize;
        require!(i <= v.holdings.len() && i < MAX_HOLDINGS, VaultError::BadIndex);
        let tightening = i < v.holdings.len()
            && v.holdings[i].destination == destination
            && cap_bps <= v.holdings[i].cap_bps;
        if tightening {
            v.holdings[i].cap_bps = cap_bps;
            v.holdings[i].name = name;
            v.drop_pending_for(index);
            emit!(MandateApplied { index, destination, cap_bps, immediate: true });
        } else {
            require!(v.pending.is_none(), VaultError::PendingExists);
            let eta = now.checked_add(v.timelock_secs).ok_or(VaultError::MathOverflow)?;
            v.pending = Some(PendingChange { index, name, destination, cap_bps, proposed_at: now, eta });
            emit!(MandateProposed { index, destination, cap_bps, eta });
        }
        Ok(())
    }

    /// Apply a proposed change once its timelock has passed. Anyone may call this.
    pub fn execute_pending(ctx: Context<Crank>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        let p = v.pending.clone().ok_or(VaultError::NothingPending)?;
        require!(now >= p.eta, VaultError::TimelockActive);
        let i = p.index as usize;
        if i == v.holdings.len() {
            require!(v.holdings.len() < MAX_HOLDINGS, VaultError::BadIndex);
            v.holdings.push(Holding { name: p.name, destination: p.destination, cap_bps: p.cap_bps,
                value: 0, principal: 0, written_off: 0, marked_at: now, growth_from: now, frozen: false, frozen_at: 0 });
        } else {
            require!(i < v.holdings.len(), VaultError::BadIndex);
            let h = &mut v.holdings[i];
            if h.destination != p.destination {
                // Nothing may be outstanding, including written-off claims still being pursued.
                require!(h.principal == 0 && h.value == 0 && h.written_off == 0, VaultError::HoldingNotEmpty);
            }
            if h.frozen {
                // Only a proposal made after the freeze, and waited out in full, can lift it.
                require!(p.proposed_at > h.frozen_at, VaultError::Frozen);
                h.frozen = false;
            }
            h.name = p.name;
            h.destination = p.destination;
            h.cap_bps = p.cap_bps;
        }
        v.pending = None;
        emit!(MandateApplied { index: p.index, destination: p.destination, cap_bps: p.cap_bps, immediate: false });
        Ok(())
    }

    /// Manager or guardian can cancel a proposed change.
    pub fn cancel_pending(ctx: Context<ManagerOrGuardian>) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        require!(v.pending.is_some(), VaultError::NothingPending);
        v.pending = None;
        emit!(PendingCancelled {});
        Ok(())
    }

    /// Move USDC from the reserve to a listed holding, within its cap, the
    /// liquidity floor, the queue and the junior-capital rule.
    pub fn allocate(ctx: Context<Allocate>, index: u8, amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let supply = ctx.accounts.share_mint.supply;
        let dest_key = ctx.accounts.destination.key();
        let dest_owner = ctx.accounts.destination.owner;
        let v = &mut ctx.accounts.vault;
        require!(!v.allocations_paused, VaultError::AllocationsPaused);
        require!(v.values_fresh(now), VaultError::StaleValues);
        v.checkpoint_fee(now)?;
        let i = index as usize;
        require!(i < v.holdings.len(), VaultError::BadIndex);
        require_keys_eq!(dest_key, v.holdings[i].destination, VaultError::NotInMandate);
        require!(v.is_outside(dest_key) && dest_owner != v.key(), VaultError::ReserveAlias);
        require!(!v.holdings[i].frozen, VaultError::Frozen);
        require!(amount <= v.cash, VaultError::NotEnoughLiquidity);
        let total = v.accounted_total()? as u128;
        let senior = v.senior(total as u64);
        require!(v.junior_capital as u128 * BPS >= MIN_JUNIOR_BPS * senior as u128, VaultError::JuniorTooThin);
        let cash_after = (v.cash - amount) as u128;
        require!(cash_after * BPS >= v.liquidity_floor_bps as u128 * total, VaultError::LiquidityFloor);
        let owed = redeem(v.queued_shares, senior, supply)? as u128;
        require!(cash_after >= owed, VaultError::QueueFirst);
        let h = &v.holdings[i];
        let exposure = (h.value.max(h.principal)) as u128 + amount as u128;
        require!(exposure * BPS <= h.cap_bps as u128 * total, VaultError::OverCap);
        v.cash -= amount;

        pay_out(&ctx.accounts.vault, &mut ctx.accounts.reserve, &ctx.accounts.destination.to_account_info(),
            &ctx.accounts.token_program, amount)?;
        let h = &mut ctx.accounts.vault.holdings[i];
        let was_closed = h.value == 0 && h.principal == 0;
        h.value = add(h.value, amount)?;
        h.principal = add(h.principal, amount)?;
        // New cash restarts the growth clock. It only counts as a fresh mark when
        // it is the whole position (the holding was empty); otherwise the rest
        // of the position still needs the value feed.
        h.growth_from = now;
        if was_closed { h.marked_at = now; }
        emit!(Allocated { index, destination: dest_key, amount, holding_value: h.value, principal: h.principal });
        Ok(())
    }

    // -------------------------------------------------------------- values

    /// The value feed reports each holding's value. A value may fall by any
    /// amount, but may rise only at `max_apr_bps` a year since that holding's last
    /// mark or cash flow, whichever is later.
    pub fn report_values(ctx: Context<ReportValues>, values: Vec<u64>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        require!(values.len() == v.holdings.len(), VaultError::BadIndex);
        v.checkpoint_fee(now)?;
        let old_total = v.accounted_total()?;
        let apr = v.max_apr_bps as u128;
        for (h, val) in v.holdings.iter_mut().zip(values.iter()) {
            let old = h.value as u128;
            let elapsed = (now - h.growth_from).max(0) as u128;
            let max_up = old * apr * elapsed / (BPS * YEAR_SECS);
            require!((*val as u128) <= old + max_up, VaultError::ValueJumpTooLarge);
            h.value = *val;
            h.marked_at = now;
            h.growth_from = now;
        }
        let new_total = v.accounted_total()?;
        v.apply_change(old_total, new_total);
        emit!(ValuesReported { values, at: now, junior_capital: v.junior_capital });
        Ok(())
    }

    /// Restore a written-down value faster than the growth limit allows. Needs
    /// the value feed and the guardian together, and never above the principal
    /// outstanding plus any written-off claim, which moves back on the books.
    pub fn recover_value(ctx: Context<Recover>, index: u8, value: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        let i = index as usize;
        require!(i < v.holdings.len(), VaultError::BadIndex);
        let h = &v.holdings[i];
        require!(value as u128 <= h.principal as u128 + h.written_off as u128, VaultError::AboveOutstanding);
        v.checkpoint_fee(now)?;
        let old_total = v.accounted_total()?;
        let h = &mut v.holdings[i];
        let back = value.saturating_sub(h.principal).min(h.written_off);
        h.written_off -= back;
        h.principal += back;
        h.value = value;
        h.marked_at = now;
        h.growth_from = now;
        let new_total = v.accounted_total()?;
        v.apply_change(old_total, new_total);
        emit!(ValueRecovered { index, value, junior_capital: v.junior_capital });
        Ok(())
    }

    /// Write a frozen holding off to zero. Needs the manager and the guardian
    /// together. The claim stays on record in `written_off` so a later recovery
    /// can be matched to it.
    pub fn write_off(ctx: Context<WriteOff>, index: u8) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        let i = index as usize;
        require!(i < v.holdings.len(), VaultError::BadIndex);
        require!(v.holdings[i].frozen, VaultError::NotFrozen);
        v.checkpoint_fee(now)?;
        let old_total = v.accounted_total()?;
        let principal = v.holdings[i].principal;
        let h = &mut v.holdings[i];
        h.written_off = add(h.written_off, principal)?;
        h.value = 0;
        h.principal = 0;
        h.marked_at = now;
        h.growth_from = now;
        let new_total = v.accounted_total()?;
        v.apply_change(old_total, new_total);
        emit!(WrittenOff { index, principal, junior_capital: v.junior_capital });
        Ok(())
    }

    /// Give up a written-off claim for good, so the holding can be re-pointed.
    /// Needs the manager and the guardian together, and is recorded.
    pub fn abandon_claim(ctx: Context<WriteOff>, index: u8) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        let i = index as usize;
        require!(i < v.holdings.len(), VaultError::BadIndex);
        require!(v.holdings[i].principal == 0 && v.holdings[i].value == 0, VaultError::HoldingNotEmpty);
        let amount = v.holdings[i].written_off;
        v.holdings[i].written_off = 0;
        emit!(ClaimAbandoned { index, amount });
        Ok(())
    }

    // -------------------------------------------------------------- guardian

    /// Pause or resume deposits and new allocations. Manager or guardian can
    /// pause; only the guardian can resume. Exits and repayments never pause.
    pub fn set_pause(ctx: Context<ManagerOrGuardian>, deposits: bool, allocations: bool) -> Result<()> {
        let who = ctx.accounts.signer.key();
        let v = &mut ctx.accounts.vault;
        let resuming = (v.deposits_paused && !deposits) || (v.allocations_paused && !allocations);
        if resuming { require_keys_eq!(who, v.guardian, VaultError::Unauthorized); }
        v.deposits_paused = deposits;
        v.allocations_paused = allocations;
        emit!(PauseSet { deposits, allocations, by: who });
        Ok(())
    }

    /// Freeze a holding: cap to zero, no new money, and any pending change to it cancelled.
    pub fn flag_holding(ctx: Context<GuardianOnly>, index: u8) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        let i = index as usize;
        require!(i < v.holdings.len(), VaultError::BadIndex);
        v.holdings[i].cap_bps = 0;
        v.holdings[i].frozen = true;
        v.holdings[i].frozen_at = now;
        v.drop_pending_for(index);
        emit!(HoldingFlagged { index });
        Ok(())
    }
}

// ------------------------------------------------------------------ maths

fn add(a: u64, b: u64) -> Result<u64> { a.checked_add(b).ok_or_else(|| error!(VaultError::MathOverflow)) }

pub fn to_shares(assets: u64, senior_assets: u64, supply: u64) -> Result<u64> {
    let s = (assets as u128) * (supply as u128 + VIRTUAL) / (senior_assets as u128 + VIRTUAL);
    u64::try_from(s).map_err(|_| error!(VaultError::MathOverflow))
}

pub fn to_assets(shares: u64, senior_assets: u64, supply: u64) -> Result<u64> {
    let a = (shares as u128) * (senior_assets as u128 + VIRTUAL) / (supply as u128 + VIRTUAL);
    u64::try_from(a).map_err(|_| error!(VaultError::MathOverflow))
}

/// What shares are paid on the way out: never more than their plain pro-rata share.
pub fn redeem(shares: u64, senior_assets: u64, supply: u64) -> Result<u64> {
    if shares == 0 || supply == 0 { return Ok(0); }
    let pro_rata = (shares as u128 * senior_assets as u128 / supply as u128) as u64;
    Ok(to_assets(shares, senior_assets, supply)?.min(pro_rata))
}

fn signer(seeds: &[Vec<u8>]) -> Vec<&[u8]> { seeds.iter().map(|s| s.as_slice()).collect() }

fn mint_shares<'info>(vault: &Account<'info, Vault>, share_mint: &Account<'info, Mint>, to: &AccountInfo<'info>,
                      token_program: &Program<'info, Token>, amount: u64) -> Result<()> {
    let seeds = vault.seeds();
    token::mint_to(CpiContext::new_with_signer(token_program.to_account_info(), MintTo {
        mint: share_mint.to_account_info(),
        to: to.clone(),
        authority: vault.to_account_info(),
    }, &[&signer(&seeds)]), amount)
}

/// Pay out of the reserve and check the reserve really went down by that much.
fn pay_out<'info>(vault: &Account<'info, Vault>, reserve: &mut Account<'info, TokenAccount>, to: &AccountInfo<'info>,
                  token_program: &Program<'info, Token>, amount: u64) -> Result<()> {
    require_keys_neq!(to.key(), reserve.key(), VaultError::ReserveAlias);
    let before = reserve.amount;
    let seeds = vault.seeds();
    token::transfer(CpiContext::new_with_signer(token_program.to_account_info(), Transfer {
        from: reserve.to_account_info(),
        to: to.clone(),
        authority: vault.to_account_info(),
    }, &[&signer(&seeds)]), amount)?;
    reserve.reload()?;
    require!(before.checked_sub(reserve.amount) == Some(amount), VaultError::BalanceMismatch);
    Ok(())
}

fn expect_credit(reserve: &mut Account<'_, TokenAccount>, before: u64, amount: u64) -> Result<()> {
    reserve.reload()?;
    require!(reserve.amount.checked_sub(before) == Some(amount), VaultError::BalanceMismatch);
    Ok(())
}

// ------------------------------------------------------------------ state

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub manager: Pubkey,
    pub guardian: Pubkey,
    pub value_feed: Pubkey,
    pub usdc_mint: Pubkey,
    pub share_mint: Pubkey,
    pub reserve: Pubkey,
    pub escrow: Pubkey,
    pub fee_bps: u16,
    pub liquidity_floor_bps: u16,
    pub max_apr_bps: u16,
    pub timelock_secs: i64,
    pub max_staleness_secs: i64,
    pub deposit_cap: u64,
    /// USDC the vault has booked. The reserve may hold more (unbooked receipts), never less.
    pub cash: u64,
    /// Manager's first-loss capital still standing, and what it has put in net.
    pub junior_capital: u64,
    pub junior_deposited: u64,
    /// Management fee owed in USDC, and the rounding remainder carried forward.
    pub fee_owed: u64,
    pub fee_carry: u64,
    pub last_fee_ts: i64,
    pub queued_shares: u64,
    pub queue_head: u64,
    pub queue_next: u64,
    pub deposits_paused: bool,
    pub allocations_paused: bool,
    #[max_len(MAX_HOLDINGS)]
    pub holdings: Vec<Holding>,
    pub pending: Option<PendingChange>,
    pub bump: u8,
}

impl Vault {
    /// Booked cash plus every holding's mark.
    pub fn accounted_total(&self) -> Result<u64> {
        let mut t = self.cash as u128;
        for h in &self.holdings { t += h.value as u128; }
        u64::try_from(t).map_err(|_| error!(VaultError::MathOverflow))
    }
    /// What belongs to holders: total less junior capital and the fee owed.
    pub fn senior(&self, total: u64) -> u64 {
        total.saturating_sub(self.junior_capital.saturating_add(self.fee_owed))
    }
    fn is_open(h: &Holding) -> bool { h.value > 0 || h.principal > 0 }
    fn is_fresh(&self, h: &Holding, now: i64) -> bool { now - h.marked_at <= self.max_staleness_secs }
    /// Every open position has a recent mark.
    pub fn values_fresh(&self, now: i64) -> bool {
        self.holdings.iter().all(|h| !Self::is_open(h) || self.is_fresh(h, now))
    }
    /// Holders' assets for pricing exits. Stale marks count as zero, and that
    /// provisional haircut runs through the same waterfall as a real loss:
    /// junior capital first, then the unpaid fee, then holders.
    pub fn exit_senior(&self, now: i64) -> Result<u64> {
        let mut haircut: u64 = 0;
        for h in &self.holdings { if !self.is_fresh(h, now) { haircut = add(haircut, h.value)?; } }
        let total = self.accounted_total()?.saturating_sub(haircut);
        let junior_left = self.junior_capital.saturating_sub(haircut);
        let past_junior = haircut.saturating_sub(self.junior_capital);
        let fee_left = self.fee_owed.saturating_sub(past_junior);
        Ok(total.saturating_sub(junior_left.saturating_add(fee_left)))
    }
    /// Charge the fee for the time since the last checkpoint, on holders' assets
    /// as they stood over that time. Call before anything changes supply or values.
    pub fn checkpoint_fee(&mut self, now: i64) -> Result<()> {
        let elapsed = now - self.last_fee_ts;
        if elapsed <= 0 { return Ok(()); }
        let senior = self.senior(self.accounted_total()?) as u128;
        let num = senior * self.fee_bps as u128 * elapsed as u128 + self.fee_carry as u128;
        let div = BPS * YEAR_SECS;
        let fee = u64::try_from(num / div).map_err(|_| error!(VaultError::MathOverflow))?;
        // Never let the fee owed exceed what is there to pay it.
        self.fee_owed = add(self.fee_owed, fee.min(self.senior(self.accounted_total()?)))?;
        self.fee_carry = (num % div) as u64;
        self.last_fee_ts = now;
        Ok(())
    }
    /// Loss waterfall: junior capital first, then the unpaid fee, then holders.
    /// Gains refill junior capital first, up to what the manager put in.
    pub fn apply_change(&mut self, old_total: u64, new_total: u64) {
        if new_total < old_total {
            let mut loss = old_total - new_total;
            let j = loss.min(self.junior_capital);
            self.junior_capital -= j;
            loss -= j;
            let f = loss.min(self.fee_owed);
            self.fee_owed -= f;
        } else {
            let gain = new_total - old_total;
            let room = self.junior_deposited.saturating_sub(self.junior_capital);
            self.junior_capital += gain.min(room);
        }
    }
    /// Cash received for a holding: principal and value fall; any excess over the
    /// value is a gain, and settles any written-off claim first.
    pub fn book_receipt(&mut self, i: usize, amount: u64, now: i64) -> Result<()> {
        self.checkpoint_fee(now)?;
        let old_total = self.accounted_total()?;
        self.cash = add(self.cash, amount)?;
        let h = &mut self.holdings[i];
        let from_principal = amount.min(h.principal);
        h.principal -= from_principal;
        // Anything beyond the open principal first settles a written-off claim.
        let rest = amount - from_principal;
        h.written_off -= rest.min(h.written_off);
        h.value = h.value.saturating_sub(amount);
        // A cash flow restarts the growth clock but is not a mark: the rest of
        // the position keeps its old report time until the value feed prices it.
        h.growth_from = now;
        let new_total = self.accounted_total()?;
        self.apply_change(old_total, new_total);
        Ok(())
    }
    /// A destination must not be one of the vault's own accounts.
    pub fn is_outside(&self, key: Pubkey) -> bool {
        key != self.reserve && key != self.escrow && key != self.share_mint && key != self.key_of_self()
    }
    fn key_of_self(&self) -> Pubkey {
        Pubkey::create_program_address(&signer(&self.seeds()), &crate::ID).unwrap_or_default()
    }
    pub fn drop_pending_for(&mut self, index: u8) {
        if self.pending.as_ref().map(|p| p.index) == Some(index) {
            self.pending = None;
            emit!(PendingCancelled {});
        }
    }
    pub fn seeds(&self) -> Vec<Vec<u8>> {
        vec![b"vault".to_vec(), self.usdc_mint.to_bytes().to_vec(), self.manager.to_bytes().to_vec(), vec![self.bump]]
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct Holding {
    pub name: [u8; 16],
    pub destination: Pubkey,
    pub cap_bps: u16,
    /// Latest mark, in USDC base units.
    pub value: u64,
    /// Cash sent out and not yet repaid or written off.
    pub principal: u64,
    /// Principal written off but still owed to the vault, kept for recoveries.
    pub written_off: u64,
    /// When the value feed last priced this holding (freshness).
    pub marked_at: i64,
    /// Start of the growth limit's clock: the last mark or cash flow.
    pub growth_from: i64,
    pub frozen: bool,
    pub frozen_at: i64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct PendingChange {
    pub index: u8,
    pub name: [u8; 16],
    pub destination: Pubkey,
    pub cap_bps: u16,
    pub proposed_at: i64,
    pub eta: i64,
}

#[account]
#[derive(InitSpace)]
pub struct WithdrawRequest {
    pub owner: Pubkey,
    pub vault: Pubkey,
    pub ticket: u64,
    /// Shares still waiting. Zero once cancelled.
    pub shares: u64,
    /// Lowest acceptable payout, USDC base units per 1,000,000 shares.
    pub min_price: u64,
    pub requested_at: i64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct InitParams {
    pub guardian: Pubkey,
    pub value_feed: Pubkey,
    pub fee_bps: u16,
    pub liquidity_floor_bps: u16,
    pub max_apr_bps: u16,
    pub timelock_secs: i64,
    pub max_staleness_secs: i64,
    pub deposit_cap: u64,
}

// ------------------------------------------------------------------ accounts

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub manager: Signer<'info>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(init, payer = manager, space = 8 + Vault::INIT_SPACE,
              seeds = [b"vault", usdc_mint.key().as_ref(), manager.key().as_ref()], bump)]
    pub vault: Account<'info, Vault>,
    #[account(init, payer = manager, seeds = [b"shares", vault.key().as_ref()], bump,
              mint::decimals = usdc_mint.decimals, mint::authority = vault)]
    pub share_mint: Account<'info, Mint>,
    #[account(init, payer = manager, seeds = [b"reserve", vault.key().as_ref()], bump,
              token::mint = usdc_mint, token::authority = vault)]
    pub reserve: Account<'info, TokenAccount>,
    #[account(init, payer = manager, seeds = [b"escrow", vault.key().as_ref()], bump,
              token::mint = share_mint, token::authority = vault)]
    pub escrow: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    pub user: Signer<'info>,
    #[account(mut, has_one = share_mint, has_one = reserve)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub share_mint: Account<'info, Mint>,
    #[account(mut)]
    pub reserve: Account<'info, TokenAccount>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = user)]
    pub user_usdc: Account<'info, TokenAccount>,
    #[account(mut, token::mint = share_mint)]
    pub user_shares: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub user: Signer<'info>,
    #[account(mut, has_one = share_mint, has_one = reserve)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub share_mint: Account<'info, Mint>,
    #[account(mut)]
    pub reserve: Account<'info, TokenAccount>,
    #[account(mut, token::mint = vault.usdc_mint)]
    pub user_usdc: Account<'info, TokenAccount>,
    #[account(mut, token::mint = share_mint, token::authority = user)]
    pub user_shares: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct RequestWithdraw<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(mut, has_one = escrow)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub escrow: Account<'info, TokenAccount>,
    #[account(mut, token::mint = vault.share_mint, token::authority = user)]
    pub user_shares: Account<'info, TokenAccount>,
    #[account(init, payer = user, space = 8 + WithdrawRequest::INIT_SPACE,
              seeds = [b"request", vault.key().as_ref(), &vault.queue_next.to_le_bytes()], bump)]
    pub request: Account<'info, WithdrawRequest>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimNext<'info> {
    #[account(mut, has_one = share_mint, has_one = reserve, has_one = escrow)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub share_mint: Account<'info, Mint>,
    #[account(mut)]
    pub reserve: Account<'info, TokenAccount>,
    #[account(mut)]
    pub escrow: Account<'info, TokenAccount>,
    #[account(mut, has_one = vault, has_one = owner,
              seeds = [b"request", vault.key().as_ref(), &vault.queue_head.to_le_bytes()], bump = request.bump)]
    pub request: Account<'info, WithdrawRequest>,
    /// CHECK: receives the request's rent; must be the request's owner (has_one above).
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = owner)]
    pub owner_usdc: Account<'info, TokenAccount>,
    #[account(mut, token::mint = share_mint, token::authority = owner)]
    pub owner_shares: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CancelWithdraw<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(mut, has_one = escrow)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub escrow: Account<'info, TokenAccount>,
    #[account(mut, token::mint = vault.share_mint, token::authority = user)]
    pub user_shares: Account<'info, TokenAccount>,
    #[account(mut, has_one = vault, constraint = request.owner == user.key() @ VaultError::Unauthorized,
              seeds = [b"request", vault.key().as_ref(), &request.ticket.to_le_bytes()], bump = request.bump)]
    pub request: Account<'info, WithdrawRequest>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct SkipClosed<'info> {
    #[account(mut)]
    pub vault: Account<'info, Vault>,
    #[account(mut, has_one = vault, has_one = owner,
              seeds = [b"request", vault.key().as_ref(), &vault.queue_head.to_le_bytes()], bump = request.bump)]
    pub request: Account<'info, WithdrawRequest>,
    /// CHECK: receives the request's rent; must be the request's owner (has_one above).
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Repay<'info> {
    pub payer: Signer<'info>,
    #[account(mut, has_one = reserve)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub reserve: Account<'info, TokenAccount>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = payer)]
    pub payer_usdc: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Reconcile<'info> {
    pub manager: Signer<'info>,
    pub value_feed: Signer<'info>,
    #[account(mut, has_one = manager, has_one = value_feed, has_one = reserve)]
    pub vault: Account<'info, Vault>,
    pub reserve: Account<'info, TokenAccount>,
}

#[derive(Accounts)]
pub struct JuniorFunds<'info> {
    pub manager: Signer<'info>,
    #[account(mut, has_one = manager, has_one = reserve, has_one = share_mint)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub reserve: Account<'info, TokenAccount>,
    pub share_mint: Account<'info, Mint>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = manager)]
    pub manager_usdc: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ManagerOnly<'info> {
    pub manager: Signer<'info>,
    #[account(mut, has_one = manager)]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct GuardianOnly<'info> {
    pub guardian: Signer<'info>,
    #[account(mut, has_one = guardian)]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct ManagerOrGuardian<'info> {
    pub signer: Signer<'info>,
    #[account(mut, constraint = signer.key() == vault.manager || signer.key() == vault.guardian @ VaultError::Unauthorized)]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct Crank<'info> {
    #[account(mut)]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct Allocate<'info> {
    pub manager: Signer<'info>,
    #[account(mut, has_one = manager, has_one = reserve, has_one = share_mint)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub reserve: Account<'info, TokenAccount>,
    pub share_mint: Account<'info, Mint>,
    #[account(mut, token::mint = vault.usdc_mint)]
    pub destination: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ReportValues<'info> {
    pub value_feed: Signer<'info>,
    #[account(mut, has_one = value_feed)]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct Recover<'info> {
    pub value_feed: Signer<'info>,
    pub guardian: Signer<'info>,
    #[account(mut, has_one = value_feed, has_one = guardian)]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct WriteOff<'info> {
    pub manager: Signer<'info>,
    pub guardian: Signer<'info>,
    #[account(mut, has_one = manager, has_one = guardian)]
    pub vault: Account<'info, Vault>,
}

// ------------------------------------------------------------------ events

#[event] pub struct VaultCreated { pub vault: Pubkey, pub manager: Pubkey, pub guardian: Pubkey, pub value_feed: Pubkey,
    pub fee_bps: u16, pub liquidity_floor_bps: u16, pub timelock_secs: i64, pub deposit_cap: u64 }
#[event] pub struct Deposited { pub user: Pubkey, pub assets: u64, pub shares: u64 }
#[event] pub struct Withdrawn { pub user: Pubkey, pub assets: u64, pub shares: u64 }
#[event] pub struct WithdrawRequested { pub user: Pubkey, pub ticket: u64, pub shares: u64, pub queued_shares: u64 }
#[event] pub struct WithdrawClaimed { pub user: Pubkey, pub ticket: u64, pub assets: u64, pub shares: u64, pub remaining: u64, pub waited_secs: i64 }
#[event] pub struct WithdrawReturned { pub user: Pubkey, pub shares: u64 }
#[event] pub struct WithdrawCancelled { pub user: Pubkey, pub ticket: u64, pub shares: u64 }
#[event] pub struct Repaid { pub index: u8, pub amount: u64, pub holding_value: u64, pub principal: u64 }
#[event] pub struct JuniorChanged { pub junior_capital: u64, pub junior_deposited: u64 }
#[event] pub struct FeeAccrued { pub fee_owed: u64 }
#[event] pub struct FeePaid { pub amount: u64, pub fee_owed: u64 }
#[event] pub struct MandateProposed { pub index: u8, pub destination: Pubkey, pub cap_bps: u16, pub eta: i64 }
#[event] pub struct MandateApplied { pub index: u8, pub destination: Pubkey, pub cap_bps: u16, pub immediate: bool }
#[event] pub struct PendingCancelled {}
#[event] pub struct Allocated { pub index: u8, pub destination: Pubkey, pub amount: u64, pub holding_value: u64, pub principal: u64 }
#[event] pub struct ValuesReported { pub values: Vec<u64>, pub at: i64, pub junior_capital: u64 }
#[event] pub struct ValueRecovered { pub index: u8, pub value: u64, pub junior_capital: u64 }
#[event] pub struct ClaimAbandoned { pub index: u8, pub amount: u64 }
#[event] pub struct WrittenOff { pub index: u8, pub principal: u64, pub junior_capital: u64 }
#[event] pub struct PauseSet { pub deposits: bool, pub allocations: bool, pub by: Pubkey }
#[event] pub struct HoldingFlagged { pub index: u8 }

// ------------------------------------------------------------------ errors

#[error_code]
pub enum VaultError {
    #[msg("Deposits are paused")] Paused,
    #[msg("Amount must be above zero")] ZeroAmount,
    #[msg("Holding values are out of date")] StaleValues,
    #[msg("Deposit would exceed the vault's cap")] DepositCap,
    #[msg("Not enough booked cash")] NotEnoughLiquidity,
    #[msg("Would take cash below the liquidity floor")] LiquidityFloor,
    #[msg("Would take the holding above its cap")] OverCap,
    #[msg("Destination is not in the mandate")] NotInMandate,
    #[msg("Index out of range")] BadIndex,
    #[msg("Basis points out of range")] BadBps,
    #[msg("Invalid parameters")] BadParams,
    #[msg("Fee above the launch maximum")] FeeTooHigh,
    #[msg("A change is already pending")] PendingExists,
    #[msg("No change is pending")] NothingPending,
    #[msg("The timelock has not passed")] TimelockActive,
    #[msg("Holding still has principal or value outstanding")] HoldingNotEmpty,
    #[msg("Not allowed")] Unauthorized,
    #[msg("Arithmetic overflow")] MathOverflow,
    #[msg("Timelock shorter than the minimum")] TimelockTooShort,
    #[msg("Manager, guardian and value feed must be different keys")] RolesOverlap,
    #[msg("Value growth limit above the ceiling")] AprTooHigh,
    #[msg("Reported value rose faster than allowed")] ValueJumpTooLarge,
    #[msg("Below the holder's minimum")] Slippage,
    #[msg("Queued withdrawals must be paid first")] QueueFirst,
    #[msg("Destination is one of the vault's own accounts")] ReserveAlias,
    #[msg("Token balance did not change by the expected amount")] BalanceMismatch,
    #[msg("No unbooked cash of that size in the reserve")] NoUnbookedCash,
    #[msg("Holding is frozen")] Frozen,
    #[msg("Holding is not frozen")] NotFrozen,
    #[msg("New allocations are paused")] AllocationsPaused,
    #[msg("Junior capital would fall below 2% of holders' assets")] JuniorTooThin,
    #[msg("Value cannot be restored above the principal outstanding")] AboveOutstanding,
    #[msg("This USDC mint is not the pinned one")] WrongMint,
    #[msg("Request has nothing left")] RequestClosed,
    #[msg("Request still has shares; cancel or claim it")] RequestOpen,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault() -> Vault {
        Vault { manager: Pubkey::default(), guardian: Pubkey::default(), value_feed: Pubkey::default(),
            usdc_mint: Pubkey::default(), share_mint: Pubkey::default(), reserve: Pubkey::default(),
            escrow: Pubkey::default(), fee_bps: 50, liquidity_floor_bps: 1000, max_apr_bps: 2000,
            timelock_secs: 1, max_staleness_secs: 3600, deposit_cap: u64::MAX, cash: 0, junior_capital: 0,
            junior_deposited: 0, fee_owed: 0, fee_carry: 0, last_fee_ts: 0, queued_shares: 0, queue_head: 0,
            queue_next: 0, deposits_paused: false, allocations_paused: false, holdings: vec![], pending: None, bump: 255 }
    }
    fn holding(value: u64, principal: u64, marked_at: i64) -> Holding {
        Holding { name: [0; 16], destination: Pubkey::new_unique(), cap_bps: 2000, value, principal, written_off: 0, marked_at, growth_from: marked_at, frozen: false, frozen_at: 0 }
    }

    #[test]
    fn first_deposit_is_one_to_one() { assert_eq!(to_shares(1_000_000, 0, 0).unwrap(), 1_000_000); }

    #[test]
    fn round_trip_never_pays_out_more() {
        let s = to_shares(5_000_000, 12_000_000, 10_000_000).unwrap();
        assert!(redeem(s, 17_000_000, 10_000_000 + s).unwrap() <= 5_000_000);
    }

    #[test]
    fn sequential_redemptions_after_a_loss_are_fair() {
        // 100 holders' worth of shares, but only 60% of the assets left.
        let (mut assets, mut supply) = (600_000u64, 1_000_000u64);
        let mut per_share = vec![];
        for _ in 0..5 {
            let paid = redeem(100_000, assets, supply).unwrap();
            assert!(paid <= 100_000 * assets / supply, "never above pro rata");
            per_share.push(paid);
            assets -= paid;
            supply -= 100_000;
        }
        // Later leavers get at least what earlier ones got.
        assert!(per_share.windows(2).all(|w| w[1] >= w[0]), "{per_share:?}");
        let last = redeem(supply, assets, supply).unwrap();
        assert_eq!(last, assets, "the last holder gets everything left");
    }

    #[test]
    fn losses_hit_junior_then_fee_then_holders_and_recoveries_refill_junior() {
        let mut v = vault();
        v.junior_capital = 2_000; v.junior_deposited = 2_000; v.fee_owed = 300;
        v.apply_change(100_000, 99_500);
        assert_eq!((v.junior_capital, v.fee_owed), (1_500, 300));
        v.apply_change(99_500, 97_000);          // 2,500 loss: 1,500 junior, 300 fee, 700 holders
        assert_eq!((v.junior_capital, v.fee_owed), (0, 0));
        v.apply_change(97_000, 98_000);          // recovery refills junior first
        assert_eq!(v.junior_capital, 1_000);
        v.apply_change(98_000, 100_000);         // only up to what was put in
        assert_eq!(v.junior_capital, 2_000);
    }

    #[test]
    fn fee_is_charged_for_time_held_and_keeps_its_remainder() {
        let mut a = vault(); a.cash = 1_000_000_000;
        let mut b = vault(); b.cash = 1_000_000_000;
        a.checkpoint_fee(1).unwrap();
        for t in 1..=10 { b.checkpoint_fee(t).unwrap(); }
        a.checkpoint_fee(10).unwrap();
        assert_eq!(a.fee_owed, b.fee_owed, "ten small checkpoints equal one big one");
        // A deposit after the checkpoint is charged only from then on.
        let mut c = vault(); c.cash = 1_000_000_000;
        c.checkpoint_fee(YEAR_SECS as i64 / 2).unwrap();
        let half = c.fee_owed;
        c.cash += 1_000_000_000;
        c.checkpoint_fee(YEAR_SECS as i64).unwrap();
        assert!(c.fee_owed > half && c.fee_owed < 3 * half + 2, "{} vs {}", c.fee_owed, half);
    }

    #[test]
    fn a_zero_mark_with_principal_out_must_still_be_fresh() {
        let mut v = vault();
        v.cash = 1_000;
        v.holdings.push(holding(0, 500, 0));
        assert!(v.values_fresh(3_600));
        assert!(!v.values_fresh(3_601), "all-zero marks no longer skip the freshness check");
    }

    #[test]
    fn exits_value_stale_marks_at_zero() {
        let mut v = vault();
        v.cash = 80_000; v.holdings.push(holding(20_000, 20_000, 0));
        assert_eq!(v.exit_senior(100).unwrap(), 100_000);
        assert_eq!(v.exit_senior(10_000).unwrap(), 80_000);
    }

    #[test]
    fn a_stale_haircut_falls_on_junior_capital_first() {
        let mut v = vault();
        v.cash = 80_000; v.junior_capital = 2_000; v.fee_owed = 100;
        v.holdings.push(holding(1_500, 1_500, 0));
        v.holdings.push(holding(18_500, 18_500, 9_000));
        // Fresh: 100,000 - 2,000 - 100.
        assert_eq!(v.exit_senior(100).unwrap(), 97_900);
        // First holding stale: its 1,500 comes off junior capital, holders unchanged.
        assert_eq!(v.exit_senior(5_000).unwrap(), 97_900);
        // Both stale: 20,000 haircut eats junior (2,000) and fee (100), holders take 17,900.
        assert_eq!(v.exit_senior(20_000).unwrap(), 80_000);
    }

    #[test]
    fn a_repayment_is_not_a_fresh_mark() {
        let mut v = vault();
        v.cash = 1_000;
        v.holdings.push(holding(10_000, 10_000, 0));
        v.book_receipt(0, 4_000, 5_000).unwrap();
        assert_eq!(v.holdings[0].marked_at, 0, "report time unchanged");
        assert_eq!(v.holdings[0].growth_from, 5_000);
        assert!(!v.values_fresh(5_000), "the remaining 6,000 is still stale");
    }

    #[test]
    fn written_off_claims_stay_on_record_and_are_settled_by_later_receipts() {
        let mut v = vault();
        v.holdings.push(holding(0, 0, 0));
        v.holdings[0].written_off = 500;
        v.book_receipt(0, 200, 10).unwrap();
        assert_eq!(v.holdings[0].written_off, 300);
        assert_eq!(v.cash, 200);
    }

    #[test]
    fn donation_attack_is_blunted() {
        let a = to_shares(1, 0, 0).unwrap();
        // Donations no longer count at all, but even if they did the virtual offset protects.
        let victim = to_shares(2_000_000_000, 1 + 1_000_000_000, a).unwrap();
        let total = 1 + 1_000_000_000 + 2_000_000_000u64;
        assert!(redeem(victim, total, a + victim).unwrap() > 1_999_000_000);
    }
}
