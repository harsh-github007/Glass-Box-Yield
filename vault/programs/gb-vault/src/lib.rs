//! Glass Box Vault (gbUSD): a USDC vault whose rules are enforced on-chain.
//!
//! What the program enforces, matching the proposal on the website:
//! - Mandate as code: money can only leave the reserve to a listed holding's
//!   destination account, and only up to that holding's cap.
//! - Timelock: adding a holding, changing its destination or raising its cap
//!   waits `timelock_secs`. Cutting a cap applies at once.
//! - Liquidity floor: an allocation may not take the USDC reserve below
//!   `liquidity_floor_bps` of total assets.
//! - Fresh values: deposits and withdrawals stop if the value feed is stale.
//! - Guardian: can pause deposits and cut any holding's cap to zero at once.
//! - Manager stake: the manager's own shares are locked in the vault.
//! - Separate keys: manager, guardian and value feed must be three different keys.
//! - Bounded value reports: a holding's reported value may fall by any amount,
//!   but may rise no faster than `max_apr_bps` a year (after Morpho's maxRate).
//! - Withdrawal queue: if the reserve is short, a holder can queue shares and
//!   claim later (after ERC-7540). Queued claims come before new allocations
//!   and before instant withdrawals.
//! - Slippage guard: every payout takes a `min_assets` floor (after Yearn's max_loss).
//! - Repayments: money coming back from a holding goes through `repay`, which
//!   lowers the holding's value in the same step, so nothing is counted twice.
//! - Every action emits an event, so a public dashboard can rebuild the books.
//!
//! This is a devnet prototype. It has not been audited.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, MintTo, Burn, Token, TokenAccount, Transfer};

declare_id!("4Uf5K78j3U94qPGdwvZ4qtRne5VDNVrwCLox9VX8H21Q");

pub const MAX_HOLDINGS: usize = 8;
pub const BPS: u128 = 10_000;
pub const YEAR_SECS: u128 = 365 * 24 * 60 * 60;
/// Virtual shares and assets added to the share price, so the first depositor
/// cannot inflate the price per share (the classic vault inflation attack).
pub const VIRTUAL: u128 = 1_000_000;
/// Shortest allowed timelock. One day in real builds; one second only in the
/// `short-timelock` test build, which must never be deployed.
#[cfg(not(feature = "short-timelock"))]
pub const MIN_TIMELOCK_SECS: i64 = 86_400;
#[cfg(feature = "short-timelock")]
pub const MIN_TIMELOCK_SECS: i64 = 1;
/// Highest yearly rate at which reported values may grow.
pub const MAX_APR_CEILING_BPS: u16 = 5_000;

#[program]
pub mod gb_vault {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>, p: InitParams) -> Result<()> {
        require!(p.fee_bps <= 200, VaultError::FeeTooHigh);
        require!(p.liquidity_floor_bps <= 10_000, VaultError::BadBps);
        require!(p.timelock_secs >= MIN_TIMELOCK_SECS, VaultError::TimelockTooShort);
        require!(p.max_staleness_secs > 0, VaultError::BadParams);
        require!(p.max_apr_bps <= MAX_APR_CEILING_BPS, VaultError::AprTooHigh);
        let m = ctx.accounts.manager.key();
        require!(p.guardian != m && p.value_feed != m && p.guardian != p.value_feed, VaultError::RolesOverlap);
        let v = &mut ctx.accounts.vault;
        v.manager = m;
        v.escrow = ctx.accounts.escrow.key();
        v.max_apr_bps = p.max_apr_bps;
        v.queued_shares = 0;
        v.guardian = p.guardian;
        v.value_feed = p.value_feed;
        v.usdc_mint = ctx.accounts.usdc_mint.key();
        v.share_mint = ctx.accounts.share_mint.key();
        v.reserve = ctx.accounts.reserve.key();
        v.stake = ctx.accounts.stake.key();
        v.fee_bps = p.fee_bps;
        v.liquidity_floor_bps = p.liquidity_floor_bps;
        v.timelock_secs = p.timelock_secs;
        v.max_staleness_secs = p.max_staleness_secs;
        v.deposit_cap = p.deposit_cap;
        v.paused = false;
        let now = Clock::get()?.unix_timestamp;
        v.last_fee_ts = now;
        v.values_updated_at = now;
        v.manager_stake_shares = 0;
        v.holdings = Vec::new();
        v.pending = None;
        v.bump = ctx.bumps.vault;
        emit!(VaultCreated { vault: v.key(), manager: v.manager, guardian: v.guardian, value_feed: v.value_feed,
            fee_bps: v.fee_bps, liquidity_floor_bps: v.liquidity_floor_bps, timelock_secs: v.timelock_secs, deposit_cap: v.deposit_cap });
        Ok(())
    }

    /// Deposit USDC and receive gbUSD shares at the current value per share.
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        let v = &ctx.accounts.vault;
        require!(!v.paused, VaultError::Paused);
        require!(amount > 0, VaultError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        require!(v.values_fresh(now), VaultError::StaleValues);
        let total = v.total_assets(ctx.accounts.reserve.amount)?;
        require!((total as u128) + (amount as u128) <= v.deposit_cap as u128, VaultError::DepositCap);
        let shares = to_shares(amount, total, ctx.accounts.share_mint.supply)?;
        require!(shares > 0, VaultError::ZeroAmount);

        token::transfer(CpiContext::new(ctx.accounts.token_program.to_account_info(), Transfer {
            from: ctx.accounts.user_usdc.to_account_info(),
            to: ctx.accounts.reserve.to_account_info(),
            authority: ctx.accounts.user.to_account_info(),
        }), amount)?;
        mint_shares(&ctx.accounts.vault, &ctx.accounts.share_mint, &ctx.accounts.user_shares.to_account_info(),
            &ctx.accounts.token_program, shares)?;
        emit!(Deposited { user: ctx.accounts.user.key(), assets: amount, shares, total_assets: total + amount });
        Ok(())
    }

    /// Burn gbUSD shares and receive USDC from the reserve at once. Only the cash
    /// not already owed to the withdrawal queue can be used; otherwise queue.
    pub fn withdraw(ctx: Context<Withdraw>, shares: u64, min_assets: u64) -> Result<()> {
        require!(shares > 0, VaultError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let v = &ctx.accounts.vault;
        require!(v.values_fresh(now), VaultError::StaleValues);
        let reserve = ctx.accounts.reserve.amount;
        let supply = ctx.accounts.share_mint.supply;
        let total = v.total_assets(reserve)?;
        let assets = to_assets(shares, total, supply)?;
        require!(assets >= min_assets, VaultError::Slippage);
        let owed = to_assets(v.queued_shares, total, supply)?;
        require!(assets as u128 + owed as u128 <= reserve as u128, VaultError::NotEnoughLiquidity);

        token::burn(CpiContext::new(ctx.accounts.token_program.to_account_info(), Burn {
            mint: ctx.accounts.share_mint.to_account_info(),
            from: ctx.accounts.user_shares.to_account_info(),
            authority: ctx.accounts.user.to_account_info(),
        }), shares)?;
        let seeds = v.seeds();
        token::transfer(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), Transfer {
            from: ctx.accounts.reserve.to_account_info(),
            to: ctx.accounts.user_usdc.to_account_info(),
            authority: ctx.accounts.vault.to_account_info(),
        }, &[&seeds.iter().map(|s| s.as_slice()).collect::<Vec<_>>()]), assets)?;
        emit!(Withdrawn { user: ctx.accounts.user.key(), assets, shares, total_assets: total - assets });
        Ok(())
    }

    /// Queue shares for withdrawal when the reserve is short. The shares move
    /// to the vault's escrow and keep earning until claimed. One open request per holder.
    pub fn request_withdraw(ctx: Context<RequestWithdraw>, shares: u64) -> Result<()> {
        require!(shares > 0, VaultError::ZeroAmount);
        token::transfer(CpiContext::new(ctx.accounts.token_program.to_account_info(), Transfer {
            from: ctx.accounts.user_shares.to_account_info(),
            to: ctx.accounts.escrow.to_account_info(),
            authority: ctx.accounts.user.to_account_info(),
        }), shares)?;
        let now = Clock::get()?.unix_timestamp;
        let r = &mut ctx.accounts.request;
        r.owner = ctx.accounts.user.key();
        r.vault = ctx.accounts.vault.key();
        r.shares = shares;
        r.requested_at = now;
        r.bump = ctx.bumps.request;
        let v = &mut ctx.accounts.vault;
        v.queued_shares = v.queued_shares.checked_add(shares).ok_or(VaultError::MathOverflow)?;
        emit!(WithdrawRequested { user: r.owner, shares, queued_shares: v.queued_shares });
        Ok(())
    }

    /// Claim a queued withdrawal once the reserve can pay it, at the value per share at claim time.
    pub fn claim_withdraw(ctx: Context<ClaimWithdraw>, min_assets: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let v = &ctx.accounts.vault;
        require!(v.values_fresh(now), VaultError::StaleValues);
        let shares = ctx.accounts.request.shares;
        let reserve = ctx.accounts.reserve.amount;
        let total = v.total_assets(reserve)?;
        let assets = to_assets(shares, total, ctx.accounts.share_mint.supply)?;
        require!(assets >= min_assets, VaultError::Slippage);
        require!(assets <= reserve, VaultError::NotEnoughLiquidity);
        let seeds = v.seeds();
        let signer: &[&[u8]] = &seeds.iter().map(|s| s.as_slice()).collect::<Vec<_>>();
        token::burn(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), Burn {
            mint: ctx.accounts.share_mint.to_account_info(),
            from: ctx.accounts.escrow.to_account_info(),
            authority: ctx.accounts.vault.to_account_info(),
        }, &[signer]), shares)?;
        token::transfer(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), Transfer {
            from: ctx.accounts.reserve.to_account_info(),
            to: ctx.accounts.user_usdc.to_account_info(),
            authority: ctx.accounts.vault.to_account_info(),
        }, &[signer]), assets)?;
        let v = &mut ctx.accounts.vault;
        v.queued_shares = v.queued_shares.checked_sub(shares).ok_or(VaultError::MathOverflow)?;
        emit!(WithdrawClaimed { user: ctx.accounts.user.key(), assets, shares, waited_secs: now - ctx.accounts.request.requested_at });
        Ok(())
    }

    /// Take back a queued request. The shares return to the holder.
    pub fn cancel_withdraw(ctx: Context<CancelWithdraw>) -> Result<()> {
        let shares = ctx.accounts.request.shares;
        let seeds = ctx.accounts.vault.seeds();
        token::transfer(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), Transfer {
            from: ctx.accounts.escrow.to_account_info(),
            to: ctx.accounts.user_shares.to_account_info(),
            authority: ctx.accounts.vault.to_account_info(),
        }, &[&seeds.iter().map(|s| s.as_slice()).collect::<Vec<_>>()]), shares)?;
        let v = &mut ctx.accounts.vault;
        v.queued_shares = v.queued_shares.checked_sub(shares).ok_or(VaultError::MathOverflow)?;
        emit!(WithdrawCancelled { user: ctx.accounts.user.key(), shares });
        Ok(())
    }

    /// Money coming back from a holding. Anyone (usually the issuer) pays USDC
    /// into the reserve and the holding's value drops by the same amount.
    pub fn repay(ctx: Context<Repay>, index: u8, amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        let i = index as usize;
        require!(i < ctx.accounts.vault.holdings.len(), VaultError::BadIndex);
        token::transfer(CpiContext::new(ctx.accounts.token_program.to_account_info(), Transfer {
            from: ctx.accounts.payer_usdc.to_account_info(),
            to: ctx.accounts.reserve.to_account_info(),
            authority: ctx.accounts.payer.to_account_info(),
        }), amount)?;
        let h = &mut ctx.accounts.vault.holdings[i];
        h.value = h.value.saturating_sub(amount);
        emit!(Repaid { index, amount, holding_value: h.value });
        Ok(())
    }

    /// The manager puts its own money in. The shares stay locked in the vault.
    pub fn seed_stake(ctx: Context<SeedStake>, amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let v = &ctx.accounts.vault;
        require!(v.values_fresh(now), VaultError::StaleValues);
        let total = v.total_assets(ctx.accounts.reserve.amount)?;
        let shares = to_shares(amount, total, ctx.accounts.share_mint.supply)?;
        token::transfer(CpiContext::new(ctx.accounts.token_program.to_account_info(), Transfer {
            from: ctx.accounts.manager_usdc.to_account_info(),
            to: ctx.accounts.reserve.to_account_info(),
            authority: ctx.accounts.manager.to_account_info(),
        }), amount)?;
        mint_shares(&ctx.accounts.vault, &ctx.accounts.share_mint, &ctx.accounts.stake.to_account_info(),
            &ctx.accounts.token_program, shares)?;
        let v = &mut ctx.accounts.vault;
        v.manager_stake_shares = v.manager_stake_shares.checked_add(shares).ok_or(VaultError::MathOverflow)?;
        emit!(StakeSeeded { assets: amount, shares, stake_shares: v.manager_stake_shares });
        Ok(())
    }

    /// Propose adding or changing a holding. Loosening waits for the timelock;
    /// cutting the cap of an existing holding, with the same destination, applies at once.
    pub fn propose_holding(ctx: Context<ManagerOnly>, index: u8, name: [u8; 16], destination: Pubkey, cap_bps: u16) -> Result<()> {
        require!(cap_bps as u128 <= BPS, VaultError::BadBps);
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        let i = index as usize;
        require!(i <= v.holdings.len() && i < MAX_HOLDINGS, VaultError::BadIndex);
        let tightening = i < v.holdings.len()
            && v.holdings[i].destination == destination
            && cap_bps <= v.holdings[i].cap_bps;
        if tightening {
            v.holdings[i].cap_bps = cap_bps;
            v.holdings[i].name = name;
            emit!(MandateApplied { index, destination, cap_bps, immediate: true });
        } else {
            require!(v.pending.is_none(), VaultError::PendingExists);
            let eta = now.checked_add(v.timelock_secs).ok_or(VaultError::MathOverflow)?;
            v.pending = Some(PendingChange { index, name, destination, cap_bps, eta });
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
            v.holdings.push(Holding { name: p.name, destination: p.destination, cap_bps: p.cap_bps, value: 0 });
        } else {
            require!(i < v.holdings.len(), VaultError::BadIndex);
            let h = &mut v.holdings[i];
            // Changing where money goes is only allowed once the old position is wound down.
            require!(h.destination == p.destination || h.value == 0, VaultError::HoldingNotEmpty);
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

    /// Move USDC from the reserve to a listed holding, within its cap and the liquidity floor.
    pub fn allocate(ctx: Context<Allocate>, index: u8, amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let reserve = ctx.accounts.reserve.amount;
        let v = &ctx.accounts.vault;
        require!(v.values_fresh(now), VaultError::StaleValues);
        let i = index as usize;
        require!(i < v.holdings.len(), VaultError::BadIndex);
        let h = &v.holdings[i];
        require_keys_eq!(ctx.accounts.destination.key(), h.destination, VaultError::NotInMandate);
        require!(amount <= reserve, VaultError::NotEnoughLiquidity);
        let total_u64 = v.total_assets(reserve)?;
        let total = total_u64 as u128;
        let after_reserve = (reserve - amount) as u128;
        require!(after_reserve * BPS >= v.liquidity_floor_bps as u128 * total, VaultError::LiquidityFloor);
        // Queued withdrawals are paid before any new money goes out.
        let owed = to_assets(v.queued_shares, total_u64, ctx.accounts.share_mint.supply)? as u128;
        require!(after_reserve >= owed, VaultError::QueueFirst);
        let new_value = h.value as u128 + amount as u128;
        require!(new_value * BPS <= h.cap_bps as u128 * total, VaultError::OverCap);

        let seeds = v.seeds();
        token::transfer(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), Transfer {
            from: ctx.accounts.reserve.to_account_info(),
            to: ctx.accounts.destination.to_account_info(),
            authority: ctx.accounts.vault.to_account_info(),
        }, &[&seeds.iter().map(|s| s.as_slice()).collect::<Vec<_>>()]), amount)?;
        let v = &mut ctx.accounts.vault;
        v.holdings[i].value = new_value as u64;
        emit!(Allocated { index, destination: ctx.accounts.destination.key(), amount, holding_value: new_value as u64 });
        Ok(())
    }

    /// The value feed reports what each holding is worth, in USDC base units.
    /// A value may fall by any amount (losses show at once) but may only rise
    /// at up to `max_apr_bps` a year since the last report.
    pub fn report_values(ctx: Context<ReportValues>, values: Vec<u64>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        require!(values.len() == v.holdings.len(), VaultError::BadIndex);
        let elapsed = (now - v.values_updated_at).max(0) as u128;
        let apr = v.max_apr_bps as u128;
        for (h, val) in v.holdings.iter_mut().zip(values.iter()) {
            let old = h.value as u128;
            let max_up = old * apr * elapsed / (BPS * YEAR_SECS);
            require!((*val as u128) <= old + max_up, VaultError::ValueJumpTooLarge);
            h.value = *val;
        }
        v.values_updated_at = now;
        emit!(ValuesReported { values, at: v.values_updated_at });
        Ok(())
    }

    /// Guardian or manager can pause new deposits; only the guardian can resume.
    pub fn set_paused(ctx: Context<ManagerOrGuardian>, paused: bool) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        let who = ctx.accounts.signer.key();
        if !paused { require_keys_eq!(who, v.guardian, VaultError::Unauthorized); }
        v.paused = paused;
        emit!(PausedSet { paused, by: who });
        Ok(())
    }

    /// Guardian exit rule: cut a holding's cap to zero at once, so no new money goes in.
    pub fn flag_holding(ctx: Context<GuardianOnly>, index: u8) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        let i = index as usize;
        require!(i < v.holdings.len(), VaultError::BadIndex);
        v.holdings[i].cap_bps = 0;
        emit!(HoldingFlagged { index });
        Ok(())
    }

    /// Mint the management fee to the manager as shares. Anyone may call this.
    pub fn accrue_fee(ctx: Context<AccrueFee>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let v = &ctx.accounts.vault;
        let elapsed = (now - v.last_fee_ts).max(0) as u128;
        // The fee is charged on outside holders only, not on the manager's own stake.
        let base = (ctx.accounts.share_mint.supply as u128).saturating_sub(v.manager_stake_shares as u128);
        let fee_shares = base * v.fee_bps as u128 * elapsed / (BPS * YEAR_SECS);
        if fee_shares > 0 {
            mint_shares(&ctx.accounts.vault, &ctx.accounts.share_mint, &ctx.accounts.manager_shares.to_account_info(),
                &ctx.accounts.token_program, u64::try_from(fee_shares).map_err(|_| error!(VaultError::MathOverflow))?)?;
        }
        // Keep the clock running if rounding gave nothing, so small fees are not lost.
        if fee_shares > 0 || base == 0 {
            ctx.accounts.vault.last_fee_ts = now;
        }
        emit!(FeeAccrued { shares: fee_shares as u64, elapsed_secs: elapsed as i64 });
        Ok(())
    }
}

// ------------------------------------------------------------------ maths

pub fn to_shares(assets: u64, total_assets: u64, supply: u64) -> Result<u64> {
    let s = (assets as u128) * (supply as u128 + VIRTUAL) / (total_assets as u128 + VIRTUAL);
    u64::try_from(s).map_err(|_| error!(VaultError::MathOverflow))
}

pub fn to_assets(shares: u64, total_assets: u64, supply: u64) -> Result<u64> {
    let a = (shares as u128) * (total_assets as u128 + VIRTUAL) / (supply as u128 + VIRTUAL);
    u64::try_from(a).map_err(|_| error!(VaultError::MathOverflow))
}

fn mint_shares<'info>(vault: &Account<'info, Vault>, share_mint: &Account<'info, Mint>, to: &AccountInfo<'info>,
                      token_program: &Program<'info, Token>, amount: u64) -> Result<()> {
    let seeds = vault.seeds();
    token::mint_to(CpiContext::new_with_signer(token_program.to_account_info(), MintTo {
        mint: share_mint.to_account_info(),
        to: to.clone(),
        authority: vault.to_account_info(),
    }, &[&seeds.iter().map(|s| s.as_slice()).collect::<Vec<_>>()]), amount)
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
    pub stake: Pubkey,
    pub escrow: Pubkey,
    pub fee_bps: u16,
    pub liquidity_floor_bps: u16,
    pub max_apr_bps: u16,
    pub timelock_secs: i64,
    pub max_staleness_secs: i64,
    pub deposit_cap: u64,
    pub queued_shares: u64,
    pub paused: bool,
    pub last_fee_ts: i64,
    pub values_updated_at: i64,
    pub manager_stake_shares: u64,
    #[max_len(MAX_HOLDINGS)]
    pub holdings: Vec<Holding>,
    pub pending: Option<PendingChange>,
    pub bump: u8,
}

impl Vault {
    pub fn total_assets(&self, reserve: u64) -> Result<u64> {
        let mut t = reserve as u128;
        for h in &self.holdings { t += h.value as u128; }
        u64::try_from(t).map_err(|_| error!(VaultError::MathOverflow))
    }
    pub fn values_fresh(&self, now: i64) -> bool {
        self.holdings.iter().all(|h| h.value == 0) || now - self.values_updated_at <= self.max_staleness_secs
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
    pub value: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct PendingChange {
    pub index: u8,
    pub name: [u8; 16],
    pub destination: Pubkey,
    pub cap_bps: u16,
    pub eta: i64,
}

#[account]
#[derive(InitSpace)]
pub struct WithdrawRequest {
    pub owner: Pubkey,
    pub vault: Pubkey,
    pub shares: u64,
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
    #[account(init, payer = manager, seeds = [b"stake", vault.key().as_ref()], bump,
              token::mint = share_mint, token::authority = vault)]
    pub stake: Account<'info, TokenAccount>,
    #[account(init, payer = manager, seeds = [b"escrow", vault.key().as_ref()], bump,
              token::mint = share_mint, token::authority = vault)]
    pub escrow: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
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
              seeds = [b"request", vault.key().as_ref(), user.key().as_ref()], bump)]
    pub request: Account<'info, WithdrawRequest>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimWithdraw<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(mut, has_one = share_mint, has_one = reserve, has_one = escrow)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub share_mint: Account<'info, Mint>,
    #[account(mut)]
    pub reserve: Account<'info, TokenAccount>,
    #[account(mut)]
    pub escrow: Account<'info, TokenAccount>,
    #[account(mut, token::mint = vault.usdc_mint)]
    pub user_usdc: Account<'info, TokenAccount>,
    #[account(mut, close = user, has_one = vault, constraint = request.owner == user.key() @ VaultError::Unauthorized,
              seeds = [b"request", vault.key().as_ref(), user.key().as_ref()], bump = request.bump)]
    pub request: Account<'info, WithdrawRequest>,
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
    #[account(mut, close = user, has_one = vault, constraint = request.owner == user.key() @ VaultError::Unauthorized,
              seeds = [b"request", vault.key().as_ref(), user.key().as_ref()], bump = request.bump)]
    pub request: Account<'info, WithdrawRequest>,
    pub token_program: Program<'info, Token>,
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
pub struct Deposit<'info> {
    pub user: Signer<'info>,
    #[account(has_one = share_mint, has_one = reserve)]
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
    #[account(has_one = share_mint, has_one = reserve)]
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
pub struct SeedStake<'info> {
    pub manager: Signer<'info>,
    #[account(mut, has_one = manager, has_one = share_mint, has_one = reserve, has_one = stake)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub share_mint: Account<'info, Mint>,
    #[account(mut)]
    pub reserve: Account<'info, TokenAccount>,
    #[account(mut)]
    pub stake: Account<'info, TokenAccount>,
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
pub struct AccrueFee<'info> {
    #[account(mut, has_one = share_mint)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub share_mint: Account<'info, Mint>,
    #[account(mut, token::mint = share_mint, token::authority = vault.manager)]
    pub manager_shares: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

// ------------------------------------------------------------------ events

#[event] pub struct VaultCreated { pub vault: Pubkey, pub manager: Pubkey, pub guardian: Pubkey, pub value_feed: Pubkey,
    pub fee_bps: u16, pub liquidity_floor_bps: u16, pub timelock_secs: i64, pub deposit_cap: u64 }
#[event] pub struct Deposited { pub user: Pubkey, pub assets: u64, pub shares: u64, pub total_assets: u64 }
#[event] pub struct Withdrawn { pub user: Pubkey, pub assets: u64, pub shares: u64, pub total_assets: u64 }
#[event] pub struct StakeSeeded { pub assets: u64, pub shares: u64, pub stake_shares: u64 }
#[event] pub struct MandateProposed { pub index: u8, pub destination: Pubkey, pub cap_bps: u16, pub eta: i64 }
#[event] pub struct MandateApplied { pub index: u8, pub destination: Pubkey, pub cap_bps: u16, pub immediate: bool }
#[event] pub struct PendingCancelled {}
#[event] pub struct Allocated { pub index: u8, pub destination: Pubkey, pub amount: u64, pub holding_value: u64 }
#[event] pub struct ValuesReported { pub values: Vec<u64>, pub at: i64 }
#[event] pub struct PausedSet { pub paused: bool, pub by: Pubkey }
#[event] pub struct HoldingFlagged { pub index: u8 }
#[event] pub struct FeeAccrued { pub shares: u64, pub elapsed_secs: i64 }
#[event] pub struct WithdrawRequested { pub user: Pubkey, pub shares: u64, pub queued_shares: u64 }
#[event] pub struct WithdrawClaimed { pub user: Pubkey, pub assets: u64, pub shares: u64, pub waited_secs: i64 }
#[event] pub struct WithdrawCancelled { pub user: Pubkey, pub shares: u64 }
#[event] pub struct Repaid { pub index: u8, pub amount: u64, pub holding_value: u64 }

// ------------------------------------------------------------------ errors

#[error_code]
pub enum VaultError {
    #[msg("Deposits are paused")] Paused,
    #[msg("Amount must be above zero")] ZeroAmount,
    #[msg("Holding values are out of date")] StaleValues,
    #[msg("Deposit would exceed the vault's cap")] DepositCap,
    #[msg("Not enough USDC in the reserve")] NotEnoughLiquidity,
    #[msg("Would take the reserve below the liquidity floor")] LiquidityFloor,
    #[msg("Would take the holding above its cap")] OverCap,
    #[msg("Destination is not in the mandate")] NotInMandate,
    #[msg("Index out of range")] BadIndex,
    #[msg("Basis points out of range")] BadBps,
    #[msg("Invalid parameters")] BadParams,
    #[msg("Fee above 2% a year")] FeeTooHigh,
    #[msg("A change is already pending")] PendingExists,
    #[msg("No change is pending")] NothingPending,
    #[msg("The timelock has not passed")] TimelockActive,
    #[msg("Holding still has value; wind it down first")] HoldingNotEmpty,
    #[msg("Not allowed")] Unauthorized,
    #[msg("Arithmetic overflow")] MathOverflow,
    #[msg("Timelock shorter than the minimum")] TimelockTooShort,
    #[msg("Manager, guardian and value feed must be different keys")] RolesOverlap,
    #[msg("Value growth limit above the ceiling")] AprTooHigh,
    #[msg("Reported value rose faster than allowed")] ValueJumpTooLarge,
    #[msg("Payout below the holder's minimum")] Slippage,
    #[msg("Queued withdrawals must be paid first")] QueueFirst,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn first_deposit_is_one_to_one() { assert_eq!(to_shares(1_000_000, 0, 0).unwrap(), 1_000_000); }
    #[test]
    fn round_trip_never_pays_out_more() {
        let s = to_shares(5_000_000, 12_000_000, 10_000_000).unwrap();
        assert!(to_assets(s, 17_000_000, 10_000_000 + s).unwrap() <= 5_000_000);
    }
    #[test]
    fn donation_attack_is_blunted() {
        // Attacker deposits 1 unit, donates 1,000 USDC to the reserve, victim deposits 2,000 USDC.
        let a = to_shares(1, 0, 0).unwrap();
        let victim = to_shares(2_000_000_000, 1 + 1_000_000_000, a).unwrap();
        assert!(victim > 0);
        let total = 1 + 1_000_000_000 + 2_000_000_000u64;
        let victim_assets = to_assets(victim, total, a + victim).unwrap();
        assert!(victim_assets > 1_999_000_000, "victim keeps over 99.95%: {victim_assets}");
    }
}
