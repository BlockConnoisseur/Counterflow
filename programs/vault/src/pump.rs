//! Protected trading on the pump.fun bonding curve from a vault trading account (CF-33).
//!
//! pump.fun pays and receives SOL with System transfers from its `user` signer, which must be a
//! data-less, System-owned account. The profile PDA holds data, so each owner gets a separate
//! trading account: the PDA `[TRADER_SEED, owner]` of this program. Nobody holds its key; only this
//! program can sign for it, and it signs only inside the two paths below, each after verifying the
//! profile's ML-DSA-44 intent. Anyone may send SOL or tokens to it (a deposit needs no approval).
//!
//! The vault builds the pump.fun instruction itself (`buy_exact_sol_in` or `sell`) from the signed
//! amounts, checks the account positions it depends on, signs only as the trading account, and
//! afterwards checks that at most the authorized input left and at least the minimum output
//! arrived. No other token account of the trading account may be handed to pump.fun. A wrong,
//! stale or hostile account list can make the trade fail, never spend more or deliver less.
//!
//! Interface: pump.fun's published IDL (pump-fun/pump-public-docs, fetched 8 Dec 2026). pump.fun
//! is upgradeable by its operators; the bounds checks hold whatever the program does.
use super::{check_active_profile, check_profile_identity, commit_nonce, custody::{admitted_mint, custody_account}, read_u64, verify_intent};
use counterflow_authorization::{Context, Operation, SIGNATURE_BYTES};
use counterflow_runtime_common::{VAULT_ID, check_system};
use solana_program::{account_info::AccountInfo, clock::Clock, entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction}, log::sol_log_data, program::{invoke, invoke_signed},
    program_error::ProgramError, pubkey, pubkey::Pubkey, sysvar::Sysvar};
use spl_token_2022_interface::{extension::StateWithExtensions, instruction::transfer_checked, state::Account};

pub(super) const TRADE: &[u8; 8] = b"CFPUMP01";
pub(super) const WITHDRAW: &[u8; 8] = b"CFTRWD01";
pub const TRADER_SEED: &[u8] = b"cf-trader";
pub const PUMP: Pubkey = pubkey!("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
/// Intents name SOL by the wrapped-SOL mint.
const SOL: Pubkey = spl_token_interface::native_mint::ID;
/// Anchor discriminators from the IDL.
const BUY_EXACT_SOL_IN: [u8; 8] = [56, 252, 116, 8, 158, 223, 205, 95];
const SELL: [u8; 8] = [51, 230, 133, 164, 1, 127, 131, 173];
const BUY: u8 = 0;
const SELL_SIDE: u8 = 1;
/// The trade spent more than authorized or delivered less than the signed minimum.
const TRADE_BOUNDS: u32 = 143;
/// An account pump.fun receives is not the one the intent names, or exposes another holding.
const TRADE_ACCOUNT: u32 = 144;
/// A withdrawal did not move exactly the authorized amount.
const WITHDRAW_MISMATCH: u32 = 145;

/// pump.fun account positions (see the IDL): mint 2, bonding curve 3, user token 5, user 6.
struct Layout { len: usize, system: usize, token_program: usize, program: usize, writable: &'static [usize] }
const BUY_LAYOUT: Layout = Layout { len: 16, system: 7, token_program: 8, program: 11, writable: &[1, 3, 4, 5, 6, 9, 13] };
const SELL_LAYOUT: Layout = Layout { len: 14, system: 7, token_program: 9, program: 11, writable: &[1, 3, 4, 5, 6, 8] };
const MINT: usize = 2;
const CURVE: usize = 3;
const USER_TOKEN: usize = 5;
const USER: usize = 6;

pub fn trader_address(owner: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[TRADER_SEED, owner.as_ref()], &VAULT_ID)
}

fn check_trader(owner: &AccountInfo<'_>, trader: &AccountInfo<'_>) -> Result<u8, ProgramError> {
    let (address, bump) = trader_address(owner.key);
    // System-owned and data-less, so System transfers work and no program state can hide in it.
    if trader.key != &address || !trader.is_writable || trader.owner != &solana_system_interface::program::ID || !trader.data_is_empty() {
        return Err(ProgramError::InvalidSeeds);
    }
    Ok(bump)
}

fn check_associated(associated: &AccountInfo<'_>) -> ProgramResult {
    if associated.key != &spl_associated_token_account_interface::program::ID || !associated.executable {
        return Err(ProgramError::IncorrectProgramId);
    }
    Ok(())
}

/// True when `info` is a token account whose owner field is `holder`.
fn held_by(info: &AccountInfo<'_>, holder: &Pubkey) -> bool {
    if info.owner != &spl_token_interface::ID && info.owner != &spl_token_2022_interface::ID { return false; }
    let Ok(data) = info.try_borrow_data() else { return true };
    match StateWithExtensions::<Account>::unpack(&data) { Ok(state) => state.base.owner == *holder, Err(_) => false }
}

/// Accounts: owner (signer, writable: pays for the token account), profile (writable), trading
/// account (writable), mint, trading token account (writable), token program, system program,
/// associated token program, then pump.fun's accounts for `buy_exact_sol_in` (16) or `sell` (14)
/// in its own order.
/// Args: side u8 (0 buy, 1 sell), amount in u64 (lamports to spend, or tokens to sell), minimum out
/// u64 (tokens, or lamports), nonce u64, expiry slot u64, ML-DSA-44 signature.
pub(super) fn trade(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    if args.len() != 33 + SIGNATURE_BYTES { return Err(ProgramError::InvalidInstructionData); }
    let [owner, profile, trader, mint, held, token_program, system, associated, venue @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !owner.is_signer { return Err(ProgramError::MissingRequiredSignature); }
    if !profile.is_writable { return Err(ProgramError::InvalidArgument); }
    check_profile_identity(owner, profile)?;
    check_active_profile(&profile.try_borrow_data()?, &owner.key.to_bytes())?;
    let bump = check_trader(owner, trader)?;
    admitted_mint(mint, token_program)?;
    check_system(system)?;
    check_associated(associated)?;
    let side = args[0];
    let amount_in = read_u64(&args[1..9])?;
    let minimum_out = read_u64(&args[9..17])?;
    if amount_in == 0 || minimum_out == 0 { return Err(ProgramError::InvalidInstructionData); }
    let (layout, discriminator) = match side { BUY => (&BUY_LAYOUT, BUY_EXACT_SOL_IN), SELL_SIDE => (&SELL_LAYOUT, SELL), _ => return Err(ProgramError::InvalidInstructionData) };
    if venue.len() != layout.len { return Err(ProgramError::NotEnoughAccountKeys); }
    let program = &venue[layout.program];
    if program.key != &PUMP || !program.executable { return Err(ProgramError::IncorrectProgramId); }
    if venue[MINT].key != mint.key || venue[USER_TOKEN].key != held.key || venue[USER].key != trader.key
        || venue[layout.system].key != system.key || venue[layout.token_program].key != token_program.key
    {
        return Err(ProgramError::Custom(TRADE_ACCOUNT));
    }
    // pump.fun gets the trading account's signature, so it must see no other holding of it and
    // neither the profile nor the owner.
    for (index, info) in venue.iter().enumerate() {
        if index == USER || index == USER_TOKEN { continue; }
        if info.key == trader.key || info.key == profile.key || info.key == owner.key || held_by(info, trader.key) {
            return Err(ProgramError::Custom(TRADE_ACCOUNT));
        }
    }

    // The token account may not exist yet; the owner pays for it.
    invoke(&spl_associated_token_account_interface::instruction::create_associated_token_account_idempotent(
        owner.key, trader.key, mint.key, token_program.key),
        &[owner.clone(), held.clone(), trader.clone(), mint.clone(), system.clone(), token_program.clone(), associated.clone()])?;
    let sol_before = trader.lamports();
    let tokens_before = custody_account(held, mint.key, trader.key, token_program.key)?;

    let curve = venue[CURVE].key;
    let (source, destination, input_mint, output_mint) = if side == BUY { (trader.key, held.key, &SOL, mint.key) } else { (held.key, trader.key, mint.key, &SOL) };
    let next_nonce = verify_intent(profile, Context {
        operation: Operation::Swap, deployment: [0; 32], program: VAULT_ID.to_bytes(),
        owner: owner.key.to_bytes(), profile: profile.key.to_bytes(), source: source.to_bytes(),
        destination: destination.to_bytes(), input_mint: input_mint.to_bytes(), output_mint: output_mint.to_bytes(),
        market: curve.to_bytes(), epoch: 0, nonce: read_u64(&args[17..25])?, expiry_slot: read_u64(&args[25..33])?,
        max_input: amount_in, min_output: minimum_out, max_fee: 0,
    }, Clock::get()?.slot, &args[33..])?;

    let metas = venue.iter().enumerate().map(|(index, info)| AccountMeta {
        pubkey: *info.key, is_signer: index == USER, is_writable: layout.writable.contains(&index),
    }).collect();
    let mut data = Vec::with_capacity(26);
    data.extend_from_slice(&discriminator);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&minimum_out.to_le_bytes());
    // buy_exact_sol_in also takes track_volume and partial_fill (OptionBool): both off.
    if side == BUY { data.extend_from_slice(&[0, 0]); }
    invoke_signed(&Instruction { program_id: PUMP, accounts: metas, data }, venue, &[&[TRADER_SEED, owner.key.as_ref(), &[bump]]])?;

    let sol_after = trader.lamports();
    let tokens_after = custody_account(held, mint.key, trader.key, token_program.key)?;
    let (spent, received) = if side == BUY {
        (sol_before.checked_sub(sol_after), tokens_after.checked_sub(tokens_before))
    } else {
        (tokens_before.checked_sub(tokens_after), sol_after.checked_sub(sol_before))
    };
    let (Some(spent), Some(received)) = (spent, received) else { return Err(ProgramError::Custom(TRADE_BOUNDS)) };
    if spent > amount_in || received < minimum_out { return Err(ProgramError::Custom(TRADE_BOUNDS)); }
    commit_nonce(profile, next_nonce)?;
    sol_log_data(&[b"CF_PUMP_TRADE_1", owner.key.as_ref(), profile.key.as_ref(), trader.key.as_ref(), curve.as_ref(),
        mint.key.as_ref(), &[side], &spent.to_le_bytes(), &received.to_le_bytes()]);
    Ok(())
}

/// Moves SOL or tokens from the trading account to the owner's wallet.
/// Accounts for SOL: owner (signer, writable), profile (writable), trading account (writable),
/// system program. For a token add: mint, trading token account (writable), owner token account
/// (writable), token program, associated token program.
/// Args: amount u64, nonce u64, expiry slot u64, ML-DSA-44 signature.
pub(super) fn withdraw(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    if args.len() != 24 + SIGNATURE_BYTES { return Err(ProgramError::InvalidInstructionData); }
    let (owner, profile, trader, system, token) = match accounts {
        [owner, profile, trader, system] => (owner, profile, trader, system, None),
        [owner, profile, trader, system, mint, held, wallet, token_program, associated] => (owner, profile, trader, system, Some((mint, held, wallet, token_program, associated))),
        _ => return Err(ProgramError::NotEnoughAccountKeys),
    };
    if !owner.is_signer { return Err(ProgramError::MissingRequiredSignature); }
    if !profile.is_writable || !owner.is_writable { return Err(ProgramError::InvalidArgument); }
    check_profile_identity(owner, profile)?;
    check_active_profile(&profile.try_borrow_data()?, &owner.key.to_bytes())?;
    let bump = check_trader(owner, trader)?;
    check_system(system)?;
    let amount = read_u64(&args[..8])?;
    if amount == 0 { return Err(ProgramError::InvalidInstructionData); }
    let seeds: &[&[u8]] = &[TRADER_SEED, owner.key.as_ref(), &[bump]];

    let (source, destination, asset) = match token {
        None => (trader.key, owner.key, SOL),
        Some((mint, held, wallet, token_program, associated)) => {
            admitted_mint(mint, token_program)?;
            check_associated(associated)?;
            invoke(&spl_associated_token_account_interface::instruction::create_associated_token_account_idempotent(
                owner.key, owner.key, mint.key, token_program.key),
                &[owner.clone(), wallet.clone(), owner.clone(), mint.clone(), system.clone(), token_program.clone(), associated.clone()])?;
            (held.key, wallet.key, *mint.key)
        }
    };
    let next_nonce = verify_intent(profile, Context {
        operation: Operation::Withdraw, deployment: [0; 32], program: VAULT_ID.to_bytes(),
        owner: owner.key.to_bytes(), profile: profile.key.to_bytes(), source: source.to_bytes(),
        destination: destination.to_bytes(), input_mint: asset.to_bytes(), output_mint: asset.to_bytes(),
        // The trading account stands in for a market, so the intent names which account it governs.
        market: trader.key.to_bytes(), epoch: 0, nonce: read_u64(&args[8..16])?,
        expiry_slot: read_u64(&args[16..24])?, max_input: amount, min_output: amount, max_fee: 0,
    }, Clock::get()?.slot, &args[24..])?;

    match token {
        None => {
            let before = trader.lamports();
            invoke_signed(&solana_system_interface::instruction::transfer(trader.key, owner.key, amount),
                &[trader.clone(), owner.clone(), system.clone()], &[seeds])?;
            if before.checked_sub(trader.lamports()) != Some(amount) { return Err(ProgramError::Custom(WITHDRAW_MISMATCH)); }
        }
        Some((mint, held, wallet, token_program, _)) => {
            let decimals = admitted_mint(mint, token_program)?.decimals;
            let held_before = custody_account(held, mint.key, trader.key, token_program.key)?;
            let wallet_before = custody_account(wallet, mint.key, owner.key, token_program.key)?;
            invoke_signed(&transfer_checked(token_program.key, held.key, mint.key, wallet.key, trader.key, &[], amount, decimals)?,
                &[held.clone(), mint.clone(), wallet.clone(), trader.clone(), token_program.clone()], &[seeds])?;
            let held_after = custody_account(held, mint.key, trader.key, token_program.key)?;
            let wallet_after = custody_account(wallet, mint.key, owner.key, token_program.key)?;
            if held_before.checked_sub(held_after) != Some(amount) || wallet_after.checked_sub(wallet_before) != Some(amount) {
                return Err(ProgramError::Custom(WITHDRAW_MISMATCH));
            }
        }
    }
    commit_nonce(profile, next_nonce)?;
    sol_log_data(&[b"CF_TRADER_WITHDRAW_1", owner.key.as_ref(), profile.key.as_ref(), trader.key.as_ref(),
        asset.as_ref(), destination.as_ref(), &amount.to_le_bytes()]);
    Ok(())
}
