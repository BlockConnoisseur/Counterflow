//! Protected swaps from custody through pinned Meteora programs (CF-32).
//!
//! The profile's ML-DSA-44 intent names the pool, both mints, both custody accounts, the exact
//! input amount and the minimum output. The vault builds the venue instruction itself (exact-in
//! `swap2`), signs only as the profile, refuses referral accounts, and afterwards checks that
//! at most the authorized input left custody and at least the minimum output arrived in custody.
//! A wrong, stale or hostile pool can make the swap fail, never move more or deliver less.
//!
//! Interfaces read from source (MeteoraAg/dynamic-bonding-curve 4d8f638 and MeteoraAg/damm-v2
//! bc7c433, 4 Dec 2026). The deployed binaries must be pinned against these before release.
use super::{check_active_profile, check_profile_identity, commit_nonce, custody::{admitted_mint, custody_account}, read_u64, verify_intent};
use counterflow_authorization::{Context, Operation, SIGNATURE_BYTES};
use counterflow_runtime_common::{PROFILE_SEED, VAULT_ID, check_system};
use solana_program::{account_info::AccountInfo, clock::Clock, entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction}, log::sol_log_data, program::{invoke, invoke_signed},
    program_error::ProgramError, pubkey, pubkey::Pubkey, sysvar::{Sysvar, instructions}};

pub(super) const SWAP: &[u8; 8] = b"CFPSWP01";
pub const DBC: Pubkey = pubkey!("dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN");
pub const DAMM_V2: Pubkey = pubkey!("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG");
/// sha256("global:swap2")[..8], the same on both programs.
const SWAP2: [u8; 8] = [0x41, 0x4b, 0x3f, 0x4c, 0xeb, 0x5b, 0x5b, 0x88];
const EXACT_IN: u8 = 0;
/// The swap moved more than authorized or delivered less than the signed minimum.
const SWAP_BOUNDS: u32 = 141;
/// An account the venue receives is not the one the intent names.
const VENUE_ACCOUNT: u32 = 142;

/// Positions inside each venue's own account list (see the module note).
struct Layout { len: usize, pool: usize, input: usize, output: usize, payer: usize, referral: usize, program: usize, writable: &'static [usize] }
const DBC_LAYOUT: Layout = Layout { len: 15, pool: 2, input: 3, output: 4, payer: 9, referral: 12, program: 14, writable: &[2, 3, 4, 5, 6] };
const DAMM_LAYOUT: Layout = Layout { len: 14, pool: 1, input: 2, output: 3, payer: 8, referral: 11, program: 13, writable: &[1, 2, 3, 4, 5] };

/// Accounts: owner (signer), profile (writable), input mint, output mint, profile input account,
/// profile output account, input token program, output token program, system, associated token
/// program, then the venue's accounts in its own order, then optionally the instructions sysvar
/// (DBC's rate-limiter window requires it).
/// Args: amount in u64, minimum out u64, nonce u64, expiry slot u64, ML-DSA-44 signature.
pub(super) fn swap(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    if args.len() != 32 + SIGNATURE_BYTES { return Err(ProgramError::InvalidInstructionData); }
    let [owner, profile, input_mint, output_mint, held_input, held_output, input_program, output_program, system, associated, venue @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !owner.is_signer { return Err(ProgramError::MissingRequiredSignature); }
    if !profile.is_writable { return Err(ProgramError::InvalidArgument); }
    let bump = check_profile_identity(owner, profile)?;
    check_active_profile(&profile.try_borrow_data()?, &owner.key.to_bytes())?;
    if input_mint.key == output_mint.key { return Err(ProgramError::InvalidArgument); }
    admitted_mint(input_mint, input_program)?;
    admitted_mint(output_mint, output_program)?;
    check_system(system)?;
    if associated.key != &spl_associated_token_account_interface::program::ID || !associated.executable {
        return Err(ProgramError::IncorrectProgramId);
    }
    let amount_in = read_u64(&args[..8])?;
    let minimum_out = read_u64(&args[8..16])?;
    if amount_in == 0 || minimum_out == 0 { return Err(ProgramError::InvalidInstructionData); }

    let is_dbc = venue.get(DBC_LAYOUT.program).map(|info| info.key) == Some(&DBC);
    let layout = if is_dbc { &DBC_LAYOUT }
        else if venue.get(DAMM_LAYOUT.program).map(|info| info.key) == Some(&DAMM_V2) { &DAMM_LAYOUT }
        else { return Err(ProgramError::IncorrectProgramId) };
    let sysvar = match venue.len().checked_sub(layout.len) {
        Some(0) => None,
        Some(1) if is_dbc && venue[layout.len].key == &instructions::ID => Some(&venue[layout.len]),
        _ => return Err(ProgramError::InvalidArgument),
    };
    let venue_program = &venue[layout.program];
    if !venue_program.executable { return Err(ProgramError::IncorrectProgramId); }
    // The venue moves tokens only between the two custody accounts, signs only as the profile, and
    // pays no referral.
    if venue[layout.input].key != held_input.key || venue[layout.output].key != held_output.key
        || venue[layout.payer].key != profile.key || venue[layout.referral].key != venue_program.key
    {
        return Err(ProgramError::Custom(VENUE_ACCOUNT));
    }

    // The output account may not exist yet; the owner pays for it.
    invoke(&spl_associated_token_account_interface::instruction::create_associated_token_account_idempotent(
        owner.key, profile.key, output_mint.key, output_program.key),
        &[owner.clone(), held_output.clone(), profile.clone(), output_mint.clone(), system.clone(), output_program.clone(), associated.clone()])?;
    let input_before = custody_account(held_input, input_mint.key, profile.key, input_program.key)?;
    let output_before = custody_account(held_output, output_mint.key, profile.key, output_program.key)?;

    let pool = venue[layout.pool].key;
    let next_nonce = verify_intent(profile, Context {
        operation: Operation::Swap, deployment: [0; 32], program: VAULT_ID.to_bytes(),
        owner: owner.key.to_bytes(), profile: profile.key.to_bytes(), source: held_input.key.to_bytes(),
        destination: held_output.key.to_bytes(), input_mint: input_mint.key.to_bytes(), output_mint: output_mint.key.to_bytes(),
        market: pool.to_bytes(), epoch: 0, nonce: read_u64(&args[16..24])?, expiry_slot: read_u64(&args[24..32])?,
        max_input: amount_in, min_output: minimum_out, max_fee: 0,
    }, Clock::get()?.slot, &args[32..])?;

    let metas = venue[..layout.len].iter().enumerate().map(|(index, info)| AccountMeta {
        pubkey: *info.key,
        is_signer: index == layout.payer,
        is_writable: layout.writable.contains(&index),
    }).chain(sysvar.map(|info| AccountMeta::new_readonly(*info.key, false))).collect();
    let mut data = Vec::with_capacity(25);
    data.extend_from_slice(&SWAP2);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&minimum_out.to_le_bytes());
    data.push(EXACT_IN);
    invoke_signed(&Instruction { program_id: *venue_program.key, accounts: metas, data }, venue,
        &[&[PROFILE_SEED, owner.key.as_ref(), &[bump]]])?;

    let input_after = custody_account(held_input, input_mint.key, profile.key, input_program.key)?;
    let output_after = custody_account(held_output, output_mint.key, profile.key, output_program.key)?;
    let spent = input_before.checked_sub(input_after).ok_or(ProgramError::Custom(SWAP_BOUNDS))?;
    let received = output_after.checked_sub(output_before).ok_or(ProgramError::Custom(SWAP_BOUNDS))?;
    if spent > amount_in || received < minimum_out { return Err(ProgramError::Custom(SWAP_BOUNDS)); }
    commit_nonce(profile, next_nonce)?;
    sol_log_data(&[b"CF_PROTECTED_SWAP_1", owner.key.as_ref(), profile.key.as_ref(), venue_program.key.as_ref(), pool.as_ref(),
        input_mint.key.as_ref(), output_mint.key.as_ref(), &spent.to_le_bytes(), &received.to_le_bytes()]);
    Ok(())
}
