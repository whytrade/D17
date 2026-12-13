//! D17 paired launch on Solana (devnet prototype).
//!
//! A new token's fair sale, paired with an existing token (YOURSELF). Buyers pay USDC; each commit is swapped into
//! YOURSELF the moment it comes in, through YOURSELF's own Meteora DAMM v2 pool. Everyone pays the same USDC price
//! per token. The sale runs in five equal rounds; take-backs (rounds 1-4) pay back in YOURSELF, never more than the
//! commit's USDC at the worst rate the sale has seen, and if round 1 misses its minimum everyone gets back all the
//! YOURSELF their commits bought. When the sale ends the raise opens a pool, token / YOURSELF, at the average price
//! paid. The creator gets none of the token: a share of the raise in YOURSELF, vesting from the pool's opening, and
//! the pool's fees, in YOURSELF. Anyone can burn tokens for their share of the pool's YOURSELF and the same share of
//! the creator's unvested pay: the V16 burn, which leaves the price where it was.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Burn, Mint, MintTo, Token, TokenAccount, Transfer};

declare_id!("2AmvE3aJAYDcDeNAKB2Z6sb1mF55477hhtPvemFzSXwg");
declare_program!(cp_amm);

const BPS: u64 = 10_000;
/// The test faucet's most per call, in whole tokens.
const FAUCET_MAX: u64 = 1_000;
/// The sale's rounds, of equal length; take-backs are open in all but the last.
const ROUNDS: i64 = 5;

/// The real mints and YOURSELF's pool, fixed in a mainnet build. A local or devnet build has none fixed: a launch
/// takes the test mints and pool it is given (scripts/paired.mjs makes them).
#[cfg(feature = "mainnet")]
mod pinned {
    use anchor_lang::prelude::Pubkey;
    /// USDC, EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
    pub const QUOTE_MINT: Option<Pubkey> = Some(Pubkey::new_from_array([
        198, 250, 122, 243, 190, 219, 173, 58, 61, 101, 243, 106, 171, 201, 116, 49, 177, 187, 228, 194, 210, 246, 224, 228, 124, 166, 2, 3, 69, 47, 93, 97,
    ]));
    /// YOURSELF, Etd4QU7PGuzh4ozkzzBBjMmySNkU21BZamB7qPR1xBLV
    pub const BASE_MINT: Option<Pubkey> = Some(Pubkey::new_from_array([
        206, 97, 82, 176, 161, 188, 6, 147, 8, 60, 220, 26, 170, 239, 90, 252, 8, 159, 76, 171, 159, 132, 0, 216, 129, 193, 186, 40, 181, 215, 48, 234,
    ]));
    // TODO: YOURSELF's DAMM v2 pool against USDC, which a commit swaps through in one hop. The only YOURSELF pool in
    // the repos is HSk5DDQFgJpUpQfrrnUwZi5H21qv3q1YvwxiKqmueidS, YOURSELF / SOL, which a USDC commit can't use as
    // `commit` is written (it would need USDC to SOL first). Put the right pool here, then remove the error.
    compile_error!("mainnet: YOURSELF's pool (pinned::AMM_POOL) is not pinned yet; see the TODO above it");
    pub const AMM_POOL: Option<Pubkey> = None;
}
#[cfg(not(feature = "mainnet"))]
mod pinned {
    use anchor_lang::prelude::Pubkey;
    pub const QUOTE_MINT: Option<Pubkey> = None;
    pub const BASE_MINT: Option<Pubkey> = None;
    pub const AMM_POOL: Option<Pubkey> = None;
}

/// True when `key` is the address fixed for this build, or nothing is fixed.
fn pinned_ok(key: Pubkey, want: Option<Pubkey>) -> bool {
    want.map_or(true, |w| w == key)
}

#[program]
pub mod d17_paired {
    use super::*;

    /// Devnet only: anyone mints themselves test tokens of a mint whose authority is this program's faucet.
    pub fn faucet(ctx: Context<Faucet>, amount: u64) -> Result<()> {
        let unit = 10u64.checked_pow(ctx.accounts.mint.decimals as u32).ok_or(PairedError::Math)?;
        let most = FAUCET_MAX.checked_mul(unit).ok_or(PairedError::Math)?;
        require!(amount > 0 && amount <= most, PairedError::FaucetAmount);
        let seeds: &[&[u8]] = &[b"faucet", &[ctx.bumps.faucet]];
        token::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                MintTo { mint: ctx.accounts.mint.to_account_info(), to: ctx.accounts.to.to_account_info(), authority: ctx.accounts.faucet.to_account_info() },
                &[seeds],
            ),
            amount,
        )
    }

    /// A creator sets up a launch: the token is minted whole into the launch's vault (the sale and the pool's side;
    /// none of it is the creator's), with the rules fixed from here on.
    pub fn create_launch(ctx: Context<CreateLaunch>, args: LaunchArgs) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(args.start >= now.saturating_sub(60) && args.end > args.start, PairedError::Schedule);
        require!(args.sale_tokens > 0 && args.pool_tokens >= args.sale_tokens, PairedError::Split);
        require!(args.protocol_bps <= 200 && args.creator_bps <= 1_000 && args.refund_bps <= 2_500 && args.swap_fee_bps <= 1_000, PairedError::Fees);
        require!(args.vest_seconds <= i64::MAX as u64, PairedError::Schedule);
        let total = add(args.sale_tokens, args.pool_tokens)?;

        let l = &mut ctx.accounts.launch;
        l.creator = ctx.accounts.creator.key();
        l.fee_receiver = args.fee_receiver;
        l.token_mint = ctx.accounts.token_mint.key();
        l.quote_mint = ctx.accounts.quote_mint.key();
        l.base_mint = ctx.accounts.base_mint.key();
        l.amm_pool = ctx.accounts.amm_pool.key();
        l.start = args.start;
        l.end = args.end;
        l.sale_tokens = args.sale_tokens;
        l.pool_tokens = args.pool_tokens;
        l.min_raise = args.min_raise;
        l.protocol_bps = args.protocol_bps;
        l.creator_bps = args.creator_bps;
        l.refund_bps = args.refund_bps;
        l.swap_fee_bps = args.swap_fee_bps;
        l.vest_seconds = args.vest_seconds.max(1);
        l.bump = ctx.bumps.launch;

        let mint_key = l.token_mint;
        let seeds: &[&[u8]] = &[b"launch", mint_key.as_ref(), &[l.bump]];
        token::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                MintTo { mint: ctx.accounts.token_mint.to_account_info(), to: ctx.accounts.token_vault.to_account_info(), authority: ctx.accounts.launch.to_account_info() },
                &[seeds],
            ),
            total,
        )
    }

    /// Commit USDC: it is swapped into YOURSELF at once, in YOURSELF's own pool, and the position records both.
    /// After round 1, only if round 1 reached its minimum.
    pub fn commit(ctx: Context<Commit>, usdc: u64, min_base: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let l = &ctx.accounts.launch;
        require!(!l.finalized && now >= l.start && now < l.end, PairedError::NotOpen);
        require!(usdc > 0, PairedError::Zero);
        let in_round1 = now < round_end(l, 0);
        require!(in_round1 || l.round1_usdc >= l.min_raise, PairedError::Missed);

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer { from: ctx.accounts.user_quote.to_account_info(), to: ctx.accounts.quote_vault.to_account_info(), authority: ctx.accounts.user.to_account_info() },
            ),
            usdc,
        )?;

        let before = ctx.accounts.base_vault.amount;
        let mint_key = l.token_mint;
        let seeds: &[&[u8]] = &[b"launch", mint_key.as_ref(), &[l.bump]];
        let a = &ctx.accounts;
        cp_amm::cpi::swap(
            CpiContext::new_with_signer(
                a.amm_program.key(),
                cp_amm::cpi::accounts::Swap {
                    pool_authority: a.amm_pool_authority.to_account_info(),
                    pool: a.amm_pool.to_account_info(),
                    input_token_account: a.quote_vault.to_account_info(),
                    output_token_account: a.base_vault.to_account_info(),
                    token_a_vault: a.amm_vault_a.to_account_info(),
                    token_b_vault: a.amm_vault_b.to_account_info(),
                    token_a_mint: a.amm_mint_a.to_account_info(),
                    token_b_mint: a.amm_mint_b.to_account_info(),
                    payer: a.launch.to_account_info(),
                    token_a_program: a.token_program.to_account_info(),
                    token_b_program: a.token_program.to_account_info(),
                    referral_token_account: None,
                    event_authority: a.amm_event_authority.to_account_info(),
                    program: a.amm_program.to_account_info(),
                },
                &[seeds],
            ),
            cp_amm::types::SwapParameters { amount_in: usdc, minimum_amount_out: min_base },
        )?;
        ctx.accounts.base_vault.reload()?;
        let got = ctx.accounts.base_vault.amount.checked_sub(before).ok_or(PairedError::Swap)?;
        require!(got >= min_base && got > 0, PairedError::Swap);

        let p = &mut ctx.accounts.position;
        if p.owner == Pubkey::default() {
            p.owner = ctx.accounts.user.key();
            p.launch = ctx.accounts.launch.key();
            p.bump = ctx.bumps.position;
        }
        p.usdc = add(p.usdc, usdc)?;
        p.base = add(p.base, got)?;
        let l = &mut ctx.accounts.launch;
        l.usdc_in = add(l.usdc_in, usdc)?;
        l.base_in = add(l.base_in, got)?;
        l.commits = add(l.commits, 1)?;
        if in_round1 {
            l.round1_usdc = add(l.round1_usdc, usdc)?;
        }
        /* the worst rate seen: the fewest YOURSELF a USDC has bought (got / usdc below worst_base / worst_usdc) */
        // SPEC? "worst rate" read as the fewest YOURSELF per USDC any commit so far has bought, taken-back ones included
        if l.worst_usdc == 0 || (got as u128) * (l.worst_usdc as u128) < (l.worst_base as u128) * (usdc as u128) {
            l.worst_base = got;
            l.worst_usdc = usdc;
        }
        Ok(())
    }

    /// Take it back, in YOURSELF. In rounds 1-4: the lower of what the commits bought and their USDC at the worst
    /// rate the sale has seen, less the refund cost; what is held back (the cost and anything over that) stays for
    /// the pool. After a launch whose round 1 missed its minimum: all the YOURSELF the commits bought, including
    /// whatever earlier take-backs held back.
    pub fn refund(ctx: Context<Refund>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let l = &ctx.accounts.launch;
        let p = &ctx.accounts.position;
        let (back, kept) = if l.failed {
            (add(p.base, p.cost)?, 0)
        } else {
            // SPEC? take-backs are open all through rounds 1-4 (no separate window after each round)
            require!(!l.finalized && now < round_end(l, ROUNDS - 2), PairedError::NotOpen);
            require!(now < round_end(l, 0) || l.round1_usdc >= l.min_raise, PairedError::Missed);
            // SPEC? the cost is refund_bps of the capped amount, one rate for rounds 1-4
            let cap = mul_div(p.usdc, l.worst_base, l.worst_usdc)?.min(p.base);
            let back = sub(cap, mul_div(cap, l.refund_bps as u64, BPS)?)?;
            (back, sub(p.base, back)?)
        };
        require!(back > 0, PairedError::Zero);
        send_tokens(&ctx.accounts.token_program, &ctx.accounts.base_vault, &ctx.accounts.user_base, &ctx.accounts.launch, back)?;
        let (usdc, base) = (p.usdc, p.base);
        let l = &mut ctx.accounts.launch;
        let p = &mut ctx.accounts.position;
        if l.failed {
            p.cost = 0;
        } else {
            if now < round_end(l, 0) {
                l.round1_usdc = sub(l.round1_usdc, usdc)?;
            }
            l.usdc_in = sub(l.usdc_in, usdc)?;
            l.base_in = sub(l.base_in, base)?;
            l.costs = add(l.costs, kept)?;
            p.cost = add(p.cost, kept)?;
        }
        p.usdc = 0;
        p.base = 0;
        Ok(())
    }

    /// After the sale, anyone: D17's fee goes out, the creator's pay is set aside to vest, the pool opens at the
    /// average price paid, and the pool tokens it does not need are burned. If round 1 missed its minimum (which can
    /// be called as soon as round 1 is over), or nothing is left in, the launch is cancelled instead.
    pub fn finalize(ctx: Context<Finalize>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let l = &ctx.accounts.launch;
        // SPEC? the minimum is round 1's USDC at round 1's end, net of take-backs made in round 1; nothing later counts
        let missed = now >= round_end(l, 0) && l.round1_usdc < l.min_raise;
        require!(!l.finalized && (now >= l.end || missed), PairedError::NotOver);
        if missed || l.base_in == 0 {
            let l = &mut ctx.accounts.launch;
            l.finalized = true;
            l.failed = true;
            return Ok(());
        }
        let fee = mul_div(l.base_in, l.protocol_bps as u64, BPS)?;
        // SPEC? the creator's share is creator_bps of the YOURSELF bought by the commits still in (not of costs)
        let pay = mul_div(l.base_in, l.creator_bps as u64, BPS)?;
        let pool_base = add(sub(sub(l.base_in, fee)?, pay)?, l.costs)?;
        /* the opening price is the average price paid, in YOURSELF: base_in / sale_tokens (worked in u128 and capped
           at pool_tokens before narrowing, so it can't overflow) */
        let pool_tokens = ((pool_base as u128) * (l.sale_tokens as u128) / (l.base_in as u128)).min(l.pool_tokens as u128) as u64;
        let unused = sub(l.pool_tokens, pool_tokens)?;
        let vest_end = now.checked_add(l.vest_seconds as i64).ok_or(PairedError::Math)?;
        let mint_key = l.token_mint;
        let seeds: &[&[u8]] = &[b"launch", mint_key.as_ref(), &[l.bump]];
        let a = &ctx.accounts;
        if fee > 0 {
            send_tokens(&a.token_program, &a.base_vault, &a.fee_base, &a.launch, fee)?;
        }
        if unused > 0 {
            token::burn(
                CpiContext::new_with_signer(
                    a.token_program.key(),
                    Burn { mint: a.token_mint.to_account_info(), from: a.token_vault.to_account_info(), authority: a.launch.to_account_info() },
                    &[seeds],
                ),
                unused,
            )?;
        }
        let l = &mut ctx.accounts.launch;
        l.finalized = true;
        l.opened_at = now;
        l.pool_base = pool_base;
        l.pool_token_reserve = pool_tokens;
        l.pay = pay;
        l.pay_unvested = pay;
        l.pay_at = now;
        l.vest_end = vest_end;
        Ok(())
    }

    /// A buyer's tokens: everyone at the same USDC price, so a share of the sale in proportion to the USDC paid.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let l = &ctx.accounts.launch;
        let p = &ctx.accounts.position;
        require!(l.finalized && !l.failed, PairedError::NotOver);
        require!(!p.claimed && p.usdc > 0, PairedError::Zero);
        let tokens = mul_div(l.sale_tokens, p.usdc, l.usdc_in)?;
        send_tokens(&ctx.accounts.token_program, &ctx.accounts.token_vault, &ctx.accounts.user_token, &ctx.accounts.launch, tokens)?;
        ctx.accounts.position.claimed = true;
        Ok(())
    }

    /// The creator's pay, in YOURSELF: what has vested of their share of the raise (a straight line from the pool's
    /// opening, less what burns have forfeited), and the pool's fees so far.
    pub fn claim_creator(ctx: Context<ClaimCreator>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let l = &ctx.accounts.launch;
        require!(l.finalized && !l.failed, PairedError::NotOver);
        vest(&mut ctx.accounts.launch, now)?;
        let l = &ctx.accounts.launch;
        // SPEC? the pool's fees are the creator's at once, not vested
        let due = add(l.pay_vested, l.fees)?;
        require!(due > 0, PairedError::Zero);
        send_tokens(&ctx.accounts.token_program, &ctx.accounts.base_vault, &ctx.accounts.creator_base, &ctx.accounts.launch, due)?;
        let l = &mut ctx.accounts.launch;
        l.pay_vested = 0;
        l.fees = 0;
        Ok(())
    }

    /// Trade against the pool (token / YOURSELF, constant product). The fee is always taken in YOURSELF and kept
    /// apart for the creator: off the YOURSELF in on a buy, off the YOURSELF out on a sell. `buy`: YOURSELF in.
    pub fn swap(ctx: Context<Swap>, amount_in: u64, min_out: u64, buy: bool) -> Result<()> {
        let l = &ctx.accounts.launch;
        require!(l.finalized && !l.failed, PairedError::NotOver);
        require!(amount_in > 0, PairedError::Zero);
        let keep = sub(BPS, l.swap_fee_bps as u64)?;
        /* the YOURSELF that goes into or out of the pool, the fee, and what the user gets */
        let (pool_moved, fee, out) = if buy {
            let net = mul_div(amount_in, keep, BPS)?;
            let out = mul_div(l.pool_token_reserve, net, add(l.pool_base, net)?)?;
            require!(out < l.pool_token_reserve, PairedError::Slippage);
            (net, sub(amount_in, net)?, out)
        } else {
            let gross = mul_div(l.pool_base, amount_in, add(l.pool_token_reserve, amount_in)?)?;
            require!(gross < l.pool_base, PairedError::Slippage);
            let out = mul_div(gross, keep, BPS)?;
            (gross, sub(gross, out)?, out)
        };
        require!(out >= min_out && out > 0, PairedError::Slippage);
        let a = &ctx.accounts;
        let (user_in, vault_in, vault_out, user_out) = if buy {
            (&a.user_base, &a.base_vault, &a.token_vault, &a.user_token)
        } else {
            (&a.user_token, &a.token_vault, &a.base_vault, &a.user_base)
        };
        token::transfer(
            CpiContext::new(a.token_program.key(), Transfer { from: user_in.to_account_info(), to: vault_in.to_account_info(), authority: a.user.to_account_info() }),
            amount_in,
        )?;
        send_tokens(&a.token_program, vault_out, user_out, &a.launch, out)?;
        let l = &mut ctx.accounts.launch;
        if buy {
            l.pool_base = add(l.pool_base, pool_moved)?;
            l.pool_token_reserve = sub(l.pool_token_reserve, out)?;
        } else {
            l.pool_token_reserve = add(l.pool_token_reserve, amount_in)?;
            l.pool_base = sub(l.pool_base, pool_moved)?;
        }
        l.fees = add(l.fees, fee)?;
        Ok(())
    }

    /// The V16 burn: burning n tokens out of the S outside the pool pays n/S of the pool's YOURSELF plus n/S of the
    /// creator's unvested pay (which they forfeit). The pool's own tokens go down by the same n/S, so the price does
    /// not move; the last burner takes what is left.
    pub fn burn(ctx: Context<BurnForBase>, amount: u64, min_out: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let l = &ctx.accounts.launch;
        require!(l.finalized && !l.failed, PairedError::NotOver);
        require!(amount > 0, PairedError::Zero);
        vest(&mut ctx.accounts.launch, now)?;
        let l = &ctx.accounts.launch;
        /* S, every token not in the pool. The creator has none, and the pool tokens the open didn't need were burned
           then, so this is the buyers' tokens, claimed or still to claim (a buyer who hasn't claimed yet still owns
           a share, so they count), plus whatever the pool has sold since */
        let outside = sub(ctx.accounts.token_mint.supply, l.pool_token_reserve)?;
        require!(amount <= outside, PairedError::Zero);
        let from_pool = mul_div(l.pool_base, amount, outside)?;
        let forfeit = mul_div(l.pay_unvested, amount, outside)?;
        let pool_cut = mul_div(l.pool_token_reserve, amount, outside)?;
        let out = add(from_pool, forfeit)?;
        require!(out >= min_out && out > 0, PairedError::Slippage);
        let a = &ctx.accounts;
        token::burn(
            CpiContext::new(a.token_program.key(), Burn { mint: a.token_mint.to_account_info(), from: a.user_token.to_account_info(), authority: a.user.to_account_info() }),
            amount,
        )?;
        let mint_key = l.token_mint;
        let seeds: &[&[u8]] = &[b"launch", mint_key.as_ref(), &[l.bump]];
        if pool_cut > 0 {
            token::burn(
                CpiContext::new_with_signer(
                    a.token_program.key(),
                    Burn { mint: a.token_mint.to_account_info(), from: a.token_vault.to_account_info(), authority: a.launch.to_account_info() },
                    &[seeds],
                ),
                pool_cut,
            )?;
        }
        send_tokens(&a.token_program, &a.base_vault, &a.user_base, &a.launch, out)?;
        let l = &mut ctx.accounts.launch;
        l.pool_base = sub(l.pool_base, from_pool)?;
        l.pool_token_reserve = sub(l.pool_token_reserve, pool_cut)?;
        l.pay_unvested = sub(l.pay_unvested, forfeit)?;
        l.pay_forfeited = add(l.pay_forfeited, forfeit)?;
        l.burned = add(l.burned, amount)?;
        Ok(())
    }
}

/// x * y / z, rounded down, in 128 bits; 0 when z is 0, an error if it doesn't fit.
fn mul_div(x: u64, y: u64, z: u64) -> Result<u64> {
    if z == 0 {
        return Ok(0);
    }
    Ok(u64::try_from((x as u128) * (y as u128) / (z as u128)).map_err(|_| PairedError::Math)?)
}

/// a + b, or an error.
fn add(a: u64, b: u64) -> Result<u64> {
    Ok(a.checked_add(b).ok_or(PairedError::Math)?)
}

/// a - b, or an error.
fn sub(a: u64, b: u64) -> Result<u64> {
    Ok(a.checked_sub(b).ok_or(PairedError::Math)?)
}

/// When round `i` (0 to 4) ends: the sale cut into five equal rounds.
fn round_end(l: &Launch, i: i64) -> i64 {
    let span = (l.end as i128) - (l.start as i128);
    ((l.start as i128) + span * ((i + 1) as i128) / (ROUNDS as i128)) as i64
}

/// The creator's pay that has vested since it was last looked at moves from unvested to vested: unvested pay falls
/// in a straight line to nothing at the vest's end, so a burn's forfeit comes only out of what was still to come.
fn vest(l: &mut Launch, now: i64) -> Result<()> {
    if now <= l.pay_at {
        return Ok(());
    }
    let moved = if now >= l.vest_end {
        l.pay_unvested
    } else {
        /* pay_at < now < vest_end here, so both spans are positive */
        mul_div(l.pay_unvested, (now - l.pay_at) as u64, (l.vest_end - l.pay_at) as u64)?
    };
    l.pay_unvested = sub(l.pay_unvested, moved)?;
    l.pay_vested = add(l.pay_vested, moved)?;
    l.pay_at = now;
    Ok(())
}

/// Tokens out of one of the launch's vaults, the launch signing.
fn send_tokens<'info>(program: &Program<'info, Token>, from: &Account<'info, TokenAccount>, to: &Account<'info, TokenAccount>, launch: &Account<'info, Launch>, amount: u64) -> Result<()> {
    let seeds: &[&[u8]] = &[b"launch", launch.token_mint.as_ref(), &[launch.bump]];
    token::transfer(
        CpiContext::new_with_signer(program.key(), Transfer { from: from.to_account_info(), to: to.to_account_info(), authority: launch.to_account_info() }, &[seeds]),
        amount,
    )
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct LaunchArgs {
    /// the sale, cut into five equal rounds
    pub start: i64,
    pub end: i64,
    pub sale_tokens: u64,
    pub pool_tokens: u64,
    /// round 1's minimum, in USDC base units
    pub min_raise: u64,
    pub protocol_bps: u16,
    /// the creator's share of the raise, paid in YOURSELF and vesting from the pool's opening
    pub creator_bps: u16,
    pub refund_bps: u16,
    pub swap_fee_bps: u16,
    pub vest_seconds: u64,
    pub fee_receiver: Pubkey,
}

#[account]
#[derive(InitSpace)]
pub struct Launch {
    pub creator: Pubkey,
    pub fee_receiver: Pubkey,
    pub token_mint: Pubkey,
    pub quote_mint: Pubkey,
    pub base_mint: Pubkey,
    /// YOURSELF's own pool, that commits swap through
    pub amm_pool: Pubkey,
    pub start: i64,
    pub end: i64,
    pub sale_tokens: u64,
    pub pool_tokens: u64,
    pub min_raise: u64,
    pub protocol_bps: u16,
    pub creator_bps: u16,
    pub refund_bps: u16,
    pub swap_fee_bps: u16,
    pub vest_seconds: u64,
    /// USDC paid and YOURSELF bought by the commits still in
    pub usdc_in: u64,
    pub base_in: u64,
    /// round 1's USDC, net of round 1's take-backs: what its minimum is checked against
    pub round1_usdc: u64,
    /// the worst rate seen, as one commit's YOURSELF bought for its USDC
    pub worst_base: u64,
    pub worst_usdc: u64,
    /// YOURSELF take-backs held back (their cost and anything over the cap), kept for the pool
    pub costs: u64,
    pub commits: u64,
    pub finalized: bool,
    pub failed: bool,
    pub opened_at: i64,
    /// the pool: its YOURSELF and its tokens
    pub pool_base: u64,
    pub pool_token_reserve: u64,
    /// the creator's pay in YOURSELF: all of it, still to vest, vested and not yet claimed, forfeited by burns
    pub pay: u64,
    pub pay_unvested: u64,
    pub pay_vested: u64,
    pub pay_forfeited: u64,
    /// when pay_unvested was last brought up to date, and when the vest ends
    pub pay_at: i64,
    pub vest_end: i64,
    /// the pool's fees, in YOURSELF, not yet claimed by the creator
    pub fees: u64,
    pub burned: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub owner: Pubkey,
    pub launch: Pubkey,
    pub usdc: u64,
    pub base: u64,
    /// YOURSELF take-backs held back from this position, all returned if the launch is cancelled
    pub cost: u64,
    pub claimed: bool,
    pub bump: u8,
}

#[derive(Accounts)]
pub struct Faucet<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    /// CHECK: the faucet's PDA, the mint authority of the test mints
    #[account(seeds = [b"faucet"], bump)]
    pub faucet: UncheckedAccount<'info>,
    #[account(mut, mint::authority = faucet)]
    pub mint: Account<'info, Mint>,
    #[account(init_if_needed, payer = user, associated_token::mint = mint, associated_token::authority = user)]
    pub to: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CreateLaunch<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(init, payer = creator, space = 8 + Launch::INIT_SPACE, seeds = [b"launch", token_mint.key().as_ref()], bump)]
    pub launch: Account<'info, Launch>,
    #[account(init, payer = creator, mint::decimals = 6, mint::authority = launch)]
    pub token_mint: Account<'info, Mint>,
    /// USDC (fixed in a mainnet build)
    #[account(constraint = pinned_ok(quote_mint.key(), pinned::QUOTE_MINT) @ PairedError::NotPinned)]
    pub quote_mint: Account<'info, Mint>,
    /// YOURSELF (fixed in a mainnet build)
    #[account(constraint = pinned_ok(base_mint.key(), pinned::BASE_MINT) @ PairedError::NotPinned)]
    pub base_mint: Account<'info, Mint>,
    /// CHECK: YOURSELF's DAMM v2 pool, owned by that program (fixed in a mainnet build); recorded so commits can only
    /// swap through it
    #[account(owner = cp_amm::ID, constraint = pinned_ok(amm_pool.key(), pinned::AMM_POOL) @ PairedError::NotPinned)]
    pub amm_pool: UncheckedAccount<'info>,
    #[account(init, payer = creator, associated_token::mint = token_mint, associated_token::authority = launch)]
    pub token_vault: Account<'info, TokenAccount>,
    #[account(init, payer = creator, associated_token::mint = quote_mint, associated_token::authority = launch)]
    pub quote_vault: Account<'info, TokenAccount>,
    #[account(init, payer = creator, associated_token::mint = base_mint, associated_token::authority = launch)]
    pub base_vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Commit<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(mut, has_one = amm_pool, has_one = quote_mint, has_one = base_mint)]
    pub launch: Account<'info, Launch>,
    #[account(init_if_needed, payer = user, space = 8 + Position::INIT_SPACE, seeds = [b"position", launch.key().as_ref(), user.key().as_ref()], bump)]
    pub position: Account<'info, Position>,
    pub quote_mint: Account<'info, Mint>,
    pub base_mint: Account<'info, Mint>,
    #[account(mut, token::mint = quote_mint, token::authority = user)]
    pub user_quote: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = quote_mint, associated_token::authority = launch)]
    pub quote_vault: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = base_mint, associated_token::authority = launch)]
    pub base_vault: Account<'info, TokenAccount>,
    /// CHECK: the recorded pool; DAMM v2 checks every account it is given against it
    #[account(mut)]
    pub amm_pool: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM v2
    pub amm_pool_authority: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM v2
    #[account(mut)]
    pub amm_vault_a: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM v2
    #[account(mut)]
    pub amm_vault_b: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM v2
    pub amm_mint_a: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM v2
    pub amm_mint_b: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM v2
    pub amm_event_authority: UncheckedAccount<'info>,
    /// CHECK: DAMM v2 itself
    #[account(address = cp_amm::ID)]
    pub amm_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Refund<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(mut, has_one = base_mint)]
    pub launch: Account<'info, Launch>,
    #[account(mut, seeds = [b"position", launch.key().as_ref(), user.key().as_ref()], bump = position.bump)]
    pub position: Account<'info, Position>,
    pub base_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = base_mint, associated_token::authority = launch)]
    pub base_vault: Account<'info, TokenAccount>,
    #[account(init_if_needed, payer = user, associated_token::mint = base_mint, associated_token::authority = user)]
    pub user_base: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Finalize<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, has_one = token_mint, has_one = base_mint)]
    pub launch: Account<'info, Launch>,
    #[account(mut)]
    pub token_mint: Account<'info, Mint>,
    pub base_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = token_mint, associated_token::authority = launch)]
    pub token_vault: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = base_mint, associated_token::authority = launch)]
    pub base_vault: Account<'info, TokenAccount>,
    /// CHECK: D17's fee receiver, as recorded
    #[account(address = launch.fee_receiver)]
    pub fee_receiver: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = payer, associated_token::mint = base_mint, associated_token::authority = fee_receiver)]
    pub fee_base: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(has_one = token_mint)]
    pub launch: Account<'info, Launch>,
    #[account(mut, seeds = [b"position", launch.key().as_ref(), user.key().as_ref()], bump = position.bump)]
    pub position: Account<'info, Position>,
    pub token_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = token_mint, associated_token::authority = launch)]
    pub token_vault: Account<'info, TokenAccount>,
    #[account(init_if_needed, payer = user, associated_token::mint = token_mint, associated_token::authority = user)]
    pub user_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimCreator<'info> {
    #[account(mut, address = launch.creator)]
    pub creator: Signer<'info>,
    #[account(mut, has_one = creator, has_one = base_mint)]
    pub launch: Account<'info, Launch>,
    pub base_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = base_mint, associated_token::authority = launch)]
    pub base_vault: Account<'info, TokenAccount>,
    #[account(init_if_needed, payer = creator, associated_token::mint = base_mint, associated_token::authority = creator)]
    pub creator_base: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Swap<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(mut, has_one = token_mint, has_one = base_mint)]
    pub launch: Account<'info, Launch>,
    pub token_mint: Account<'info, Mint>,
    pub base_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = token_mint, associated_token::authority = launch)]
    pub token_vault: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = base_mint, associated_token::authority = launch)]
    pub base_vault: Account<'info, TokenAccount>,
    #[account(init_if_needed, payer = user, associated_token::mint = token_mint, associated_token::authority = user)]
    pub user_token: Account<'info, TokenAccount>,
    #[account(init_if_needed, payer = user, associated_token::mint = base_mint, associated_token::authority = user)]
    pub user_base: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct BurnForBase<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(mut, has_one = token_mint, has_one = base_mint)]
    pub launch: Account<'info, Launch>,
    #[account(mut)]
    pub token_mint: Account<'info, Mint>,
    pub base_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = token_mint, associated_token::authority = launch)]
    pub token_vault: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = base_mint, associated_token::authority = launch)]
    pub base_vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = token_mint, token::authority = user)]
    pub user_token: Account<'info, TokenAccount>,
    #[account(init_if_needed, payer = user, associated_token::mint = base_mint, associated_token::authority = user)]
    pub user_base: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[error_code]
pub enum PairedError {
    #[msg("the faucet gives between 1 unit and 1,000 tokens a call")]
    FaucetAmount,
    #[msg("the sale must end after it starts, and start no earlier than now")]
    Schedule,
    #[msg("the pool's tokens must be at least the sale's")]
    Split,
    #[msg("a fee is over its cap")]
    Fees,
    #[msg("the sale is not open")]
    NotOpen,
    #[msg("the sale is not over")]
    NotOver,
    #[msg("nothing to do")]
    Zero,
    #[msg("the swap into the base token returned less than asked")]
    Swap,
    #[msg("less out than the minimum")]
    Slippage,
    #[msg("round 1 missed its minimum: finalize, then take it all back")]
    Missed,
    #[msg("a number went out of range")]
    Math,
    #[msg("not the mint or pool this build is fixed to")]
    NotPinned,
}
