//! D17 paired launch on Solana (devnet prototype).
//!
//! A new token's fair sale, paired with an existing token (YOURSELF). Buyers pay USDC; each commit is swapped into
//! YOURSELF the moment it comes in, through YOURSELF's own Meteora DAMM v2 pool. Everyone pays the same USDC price
//! per token. Refunds pay back in YOURSELF. When the sale ends the raise opens a pool, token / YOURSELF, at the
//! average price paid, and from then on anyone can burn tokens for their share of the pool's YOURSELF: the V16 burn,
//! `pool YOURSELF x amount / tokens outside the pool`, which leaves the price where it was.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Burn, Mint, MintTo, Token, TokenAccount, Transfer};

declare_id!("2AmvE3aJAYDcDeNAKB2Z6sb1mF55477hhtPvemFzSXwg");
declare_program!(cp_amm);

const BPS: u64 = 10_000;
/// The test faucet's most per call, in whole tokens.
const FAUCET_MAX: u64 = 1_000;

#[program]
pub mod d17_paired {
    use super::*;

    /// Devnet only: anyone mints themselves test tokens of a mint whose authority is this program's faucet.
    pub fn faucet(ctx: Context<Faucet>, amount: u64) -> Result<()> {
        let most = FAUCET_MAX.checked_mul(10u64.pow(ctx.accounts.mint.decimals as u32)).unwrap();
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

    /// A creator sets up a launch: the token is minted whole into the launch's vault (the sale, the pool's side and
    /// the creator's allocation), with the rules fixed from here on.
    pub fn create_launch(ctx: Context<CreateLaunch>, args: LaunchArgs) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(args.start >= now - 60 && args.end > args.start, PairedError::Schedule);
        require!(args.sale_tokens > 0 && args.pool_tokens >= args.sale_tokens, PairedError::Split);
        require!(args.protocol_bps <= 200 && args.treasury_bps <= 1_000 && args.refund_bps <= 2_500 && args.swap_fee_bps <= 1_000, PairedError::Fees);
        let total = args.sale_tokens.checked_add(args.pool_tokens).and_then(|x| x.checked_add(args.creator_tokens)).ok_or(PairedError::Split)?;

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
        l.creator_tokens = args.creator_tokens;
        l.min_raise = args.min_raise;
        l.protocol_bps = args.protocol_bps;
        l.treasury_bps = args.treasury_bps;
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
    pub fn commit(ctx: Context<Commit>, usdc: u64, min_base: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let l = &ctx.accounts.launch;
        require!(!l.finalized && now >= l.start && now < l.end, PairedError::NotOpen);
        require!(usdc > 0, PairedError::Zero);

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
        p.usdc = p.usdc.checked_add(usdc).unwrap();
        p.base = p.base.checked_add(got).unwrap();
        let l = &mut ctx.accounts.launch;
        l.usdc_in = l.usdc_in.checked_add(usdc).unwrap();
        l.base_in = l.base_in.checked_add(got).unwrap();
        l.commits = l.commits.checked_add(1).unwrap();
        Ok(())
    }

    /// Take it back, in YOURSELF: during the sale less the refund cost (which stays for the pool); after a launch
    /// that missed its minimum, all of it, the cost included.
    pub fn refund(ctx: Context<Refund>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let l = &ctx.accounts.launch;
        let p = &ctx.accounts.position;
        let (back, cost) = if l.failed {
            (p.base.checked_add(p.cost).unwrap(), 0)
        } else {
            require!(!l.finalized && now < l.end, PairedError::NotOpen);
            let cost = mul_div(p.base, l.refund_bps as u64, BPS);
            (p.base - cost, cost)
        };
        require!(back > 0, PairedError::Zero);
        let mint_key = l.token_mint;
        let seeds: &[&[u8]] = &[b"launch", mint_key.as_ref(), &[l.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer { from: ctx.accounts.base_vault.to_account_info(), to: ctx.accounts.user_base.to_account_info(), authority: ctx.accounts.launch.to_account_info() },
                &[seeds],
            ),
            back,
        )?;
        let (usdc, base) = (p.usdc, p.base);
        let l = &mut ctx.accounts.launch;
        let p = &mut ctx.accounts.position;
        if l.failed {
            p.cost = 0;
        } else {
            l.usdc_in -= usdc;
            l.base_in -= base;
            l.costs = l.costs.checked_add(cost).unwrap();
            p.cost = p.cost.checked_add(cost).unwrap();
        }
        p.usdc = 0;
        p.base = 0;
        Ok(())
    }

    /// After the sale, anyone: the fees go out (D17's, the creator's), the pool opens at the average price paid, and
    /// the pool tokens it does not need are burned. Short of the minimum, the launch is cancelled instead.
    pub fn finalize(ctx: Context<Finalize>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let l = &ctx.accounts.launch;
        require!(!l.finalized && now >= l.end, PairedError::NotOver);
        if l.usdc_in < l.min_raise || l.base_in == 0 {
            let l = &mut ctx.accounts.launch;
            l.finalized = true;
            l.failed = true;
            return Ok(());
        }
        let fee = mul_div(l.base_in, l.protocol_bps as u64, BPS);
        let treasury = mul_div(l.base_in, l.treasury_bps as u64, BPS);
        let pool_base = l.base_in - fee - treasury + l.costs;
        /* the opening price is the average price paid, in YOURSELF: base_in / sale_tokens */
        let pool_tokens = mul_div(pool_base, l.sale_tokens, l.base_in).min(l.pool_tokens);
        let unused = l.pool_tokens - pool_tokens;
        let mint_key = l.token_mint;
        let seeds: &[&[u8]] = &[b"launch", mint_key.as_ref(), &[l.bump]];
        let a = &ctx.accounts;
        for (to, amount) in [(&a.fee_base, fee), (&a.creator_base, treasury)] {
            if amount > 0 {
                token::transfer(
                    CpiContext::new_with_signer(
                        a.token_program.key(),
                        Transfer { from: a.base_vault.to_account_info(), to: to.to_account_info(), authority: a.launch.to_account_info() },
                        &[seeds],
                    ),
                    amount,
                )?;
            }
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
        Ok(())
    }

    /// A buyer's tokens: everyone at the same USDC price, so a share of the sale in proportion to the USDC paid.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let l = &ctx.accounts.launch;
        let p = &ctx.accounts.position;
        require!(l.finalized && !l.failed, PairedError::NotOver);
        require!(!p.claimed && p.usdc > 0, PairedError::Zero);
        let tokens = mul_div(l.sale_tokens, p.usdc, l.usdc_in);
        send_tokens(&ctx.accounts.token_program, &ctx.accounts.token_vault, &ctx.accounts.user_token, &ctx.accounts.launch, tokens)?;
        ctx.accounts.position.claimed = true;
        Ok(())
    }

    /// The creator's allocation, unlocking in a straight line from the pool's opening.
    pub fn claim_creator(ctx: Context<ClaimCreator>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let l = &ctx.accounts.launch;
        require!(l.finalized && !l.failed, PairedError::NotOver);
        let gone = (now - l.opened_at).max(0) as u64;
        let vested = if gone >= l.vest_seconds { l.creator_tokens } else { mul_div(l.creator_tokens, gone, l.vest_seconds) };
        let due = vested - l.creator_claimed;
        require!(due > 0, PairedError::Zero);
        send_tokens(&ctx.accounts.token_program, &ctx.accounts.token_vault, &ctx.accounts.creator_token, &ctx.accounts.launch, due)?;
        ctx.accounts.launch.creator_claimed = vested;
        Ok(())
    }

    /// Trade against the pool (token / YOURSELF, constant product, the fee left in the pool). `buy`: YOURSELF in.
    pub fn swap(ctx: Context<Swap>, amount_in: u64, min_out: u64, buy: bool) -> Result<()> {
        let l = &ctx.accounts.launch;
        require!(l.finalized && !l.failed, PairedError::NotOver);
        require!(amount_in > 0, PairedError::Zero);
        let (r_in, r_out) = if buy { (l.pool_base, l.pool_token_reserve) } else { (l.pool_token_reserve, l.pool_base) };
        let net = mul_div(amount_in, BPS - l.swap_fee_bps as u64, BPS);
        let out = mul_div(r_out, net, r_in.checked_add(net).unwrap());
        require!(out >= min_out && out > 0 && out < r_out, PairedError::Slippage);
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
            l.pool_base += amount_in;
            l.pool_token_reserve -= out;
        } else {
            l.pool_token_reserve += amount_in;
            l.pool_base -= out;
        }
        Ok(())
    }

    /// The V16 burn: burn tokens for their share of the pool's YOURSELF, pool YOURSELF x amount / tokens outside the
    /// pool. The pool's own tokens go down by the same share, so the price does not move.
    pub fn burn(ctx: Context<BurnForBase>, amount: u64, min_out: u64) -> Result<()> {
        let l = &ctx.accounts.launch;
        require!(l.finalized && !l.failed, PairedError::NotOver);
        require!(amount > 0, PairedError::Zero);
        let outside = ctx.accounts.token_mint.supply - l.pool_token_reserve;
        let out = mul_div(l.pool_base, amount, outside);
        let pool_cut = mul_div(l.pool_token_reserve, amount, outside);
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
        l.pool_base -= out;
        l.pool_token_reserve -= pool_cut;
        l.burned = l.burned.checked_add(amount).unwrap();
        Ok(())
    }
}

/// x * y / z, rounded down, in 128 bits.
fn mul_div(x: u64, y: u64, z: u64) -> u64 {
    if z == 0 {
        return 0;
    }
    ((x as u128) * (y as u128) / (z as u128)) as u64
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
    pub start: i64,
    pub end: i64,
    pub sale_tokens: u64,
    pub pool_tokens: u64,
    pub creator_tokens: u64,
    /// in USDC base units
    pub min_raise: u64,
    pub protocol_bps: u16,
    pub treasury_bps: u16,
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
    pub creator_tokens: u64,
    pub min_raise: u64,
    pub protocol_bps: u16,
    pub treasury_bps: u16,
    pub refund_bps: u16,
    pub swap_fee_bps: u16,
    pub vest_seconds: u64,
    /// USDC paid and YOURSELF bought by the commits still in
    pub usdc_in: u64,
    pub base_in: u64,
    /// refund costs kept for the pool (YOURSELF)
    pub costs: u64,
    pub commits: u64,
    pub finalized: bool,
    pub failed: bool,
    pub opened_at: i64,
    /// the pool: its YOURSELF and its tokens
    pub pool_base: u64,
    pub pool_token_reserve: u64,
    pub creator_claimed: u64,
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
    /// refund costs paid, returned if the launch is cancelled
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
    pub quote_mint: Account<'info, Mint>,
    pub base_mint: Account<'info, Mint>,
    /// CHECK: YOURSELF's DAMM v2 pool, owned by that program; recorded so commits can only swap through it
    #[account(owner = cp_amm::ID)]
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
    /// CHECK: the creator, as recorded
    #[account(address = launch.creator)]
    pub creator: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = payer, associated_token::mint = base_mint, associated_token::authority = creator)]
    pub creator_base: Account<'info, TokenAccount>,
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
    #[account(mut, has_one = token_mint, has_one = creator)]
    pub launch: Account<'info, Launch>,
    pub token_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = token_mint, associated_token::authority = launch)]
    pub token_vault: Account<'info, TokenAccount>,
    #[account(init_if_needed, payer = creator, associated_token::mint = token_mint, associated_token::authority = creator)]
    pub creator_token: Account<'info, TokenAccount>,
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
}
