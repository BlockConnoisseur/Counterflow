//! Opt-in protected custody for an ordinary (hook-free) token such as the two-way flagship (CF-32).
//!
//! Anyone may deposit from their own wallet into their profile's associated token account. Tokens
//! leave that account only through a path that verifies the profile's ML-DSA-44 intent: the
//! withdrawal below, or a protected swap. The profile PDA owns the account, so a wallet (Ed25519)
//! key alone cannot move or burn custody balances.
//!
//! Admission refuses mints whose issuer could still reach custody balances without the holder:
//! a freeze authority, a permanent delegate, a transfer hook, default-frozen accounts,
//! confidential transfers, non-transferable or pausable tokens, and any other Token-2022 extension
//! not listed in `ALLOWED`.
use super::{check_active_profile, check_profile_identity, commit_nonce, market::associated_token, read_u64, verify_intent};
use counterflow_authorization::{Context, Operation, SIGNATURE_BYTES};
use counterflow_runtime_common::{PROFILE_SEED, VAULT_ID, check_system};
use solana_program::{account_info::AccountInfo, clock::Clock, entrypoint::ProgramResult, log::sol_log_data,
    program::{invoke, invoke_signed}, program_error::ProgramError, pubkey::Pubkey, sysvar::Sysvar};
use spl_token_2022_interface::{
    extension::{BaseStateWithExtensions, ExtensionType, StateWithExtensions},
    instruction::transfer_checked,
    state::{Account, AccountState, Mint},
};

pub(super) const DEPOSIT: &[u8; 8] = b"CFCDEP01";
pub(super) const WITHDRAW: &[u8; 8] = b"CFCWDR01";
/// Custody movement whose amounts did not match the requested amount exactly (for example a
/// transfer fee): refused so the authorized amount is always the amount moved.
const AMOUNT_MISMATCH: u32 = 140;
const ALLOWED: [ExtensionType; 2] = [ExtensionType::MetadataPointer, ExtensionType::TokenMetadata];

pub(super) struct Admitted { pub decimals: u8 }

/// The token program of an admitted mint (SPL Token or Token-2022) and its decimals.
pub(super) fn admitted_mint(mint: &AccountInfo<'_>, token_program: &AccountInfo<'_>) -> Result<Admitted, ProgramError> {
    if mint.owner != token_program.key || !token_program.executable
        || (token_program.key != &spl_token_interface::ID && token_program.key != &spl_token_2022_interface::ID)
    {
        return Err(ProgramError::IncorrectProgramId);
    }
    let data = mint.try_borrow_data()?;
    let state = StateWithExtensions::<Mint>::unpack(&data)?;
    if !state.base.is_initialized || state.base.freeze_authority.is_some() {
        return Err(ProgramError::InvalidAccountData);
    }
    if token_program.key == &spl_token_2022_interface::ID
        && state.get_extension_types()?.iter().any(|kind| !ALLOWED.contains(kind))
    {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(Admitted { decimals: state.base.decimals })
}

/// An associated token account of `authority` for `mint`, unencumbered, and its balance.
pub(super) fn custody_account(account: &AccountInfo<'_>, mint: &Pubkey, authority: &Pubkey, token_program: &Pubkey) -> Result<u64, ProgramError> {
    if account.key != &associated_token(authority, mint, token_program) || !account.is_writable || account.owner != token_program {
        return Err(ProgramError::InvalidSeeds);
    }
    let data = account.try_borrow_data()?;
    let state = StateWithExtensions::<Account>::unpack(&data)?.base;
    if state.mint != *mint || state.owner != *authority || state.state != AccountState::Initialized
        || state.delegate.is_some() || state.close_authority.is_some()
        // Wrapped SOL is the one native account admitted, so SOL can be a custody and swap asset.
        || (state.is_native.is_some() && *mint != spl_token_interface::native_mint::ID)
    {
        return Err(ProgramError::IllegalOwner);
    }
    Ok(state.amount)
}

fn create_associated<'a>(payer: &AccountInfo<'a>, account: &AccountInfo<'a>, authority: &AccountInfo<'a>, mint: &AccountInfo<'a>,
    system: &AccountInfo<'a>, token_program: &AccountInfo<'a>, associated: &AccountInfo<'a>) -> ProgramResult {
    invoke(&spl_associated_token_account_interface::instruction::create_associated_token_account_idempotent(
        payer.key, authority.key, mint.key, token_program.key),
        &[payer.clone(), account.clone(), authority.clone(), mint.clone(), system.clone(), token_program.clone(), associated.clone()])
}

pub(super) fn deposit(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    if args.len() != 8 { return Err(ProgramError::InvalidInstructionData); }
    move_tokens(accounts, args, false)
}

pub(super) fn withdraw(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    if args.len() != 24 + SIGNATURE_BYTES { return Err(ProgramError::InvalidInstructionData); }
    move_tokens(accounts, args, true)
}

fn move_tokens(accounts: &[AccountInfo<'_>], args: &[u8], withdrawal: bool) -> ProgramResult {
    let [owner, profile, mint, wallet_token, profile_token, token_program, system, associated] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !owner.is_signer { return Err(ProgramError::MissingRequiredSignature); }
    let bump = check_profile_identity(owner, profile)?;
    check_active_profile(&profile.try_borrow_data()?, &owner.key.to_bytes())?;
    let admitted = admitted_mint(mint, token_program)?;
    check_system(system)?;
    if associated.key != &spl_associated_token_account_interface::program::ID || !associated.executable {
        return Err(ProgramError::IncorrectProgramId);
    }
    let amount = read_u64(&args[..8])?;
    if amount == 0 { return Err(ProgramError::InvalidInstructionData); }
    // The receiving side may not exist yet; the owner pays for it.
    let receiving = if withdrawal { (wallet_token, owner) } else { (profile_token, profile) };
    create_associated(owner, receiving.0, receiving.1, mint, system, token_program, associated)?;
    let wallet_before = custody_account(wallet_token, mint.key, owner.key, token_program.key)?;
    let profile_before = custody_account(profile_token, mint.key, profile.key, token_program.key)?;
    let (source, destination, authority) = if withdrawal { (profile_token, wallet_token, profile) } else { (wallet_token, profile_token, owner) };
    let next_nonce = if withdrawal {
        if !profile.is_writable { return Err(ProgramError::InvalidArgument); }
        Some(verify_intent(profile, Context {
            operation: Operation::Withdraw, deployment: [0; 32], program: VAULT_ID.to_bytes(),
            owner: owner.key.to_bytes(), profile: profile.key.to_bytes(), source: source.key.to_bytes(),
            destination: destination.key.to_bytes(), input_mint: mint.key.to_bytes(), output_mint: mint.key.to_bytes(),
            // Custody has no market; the mint stands in so the intent names what it governs.
            market: mint.key.to_bytes(), epoch: 0, nonce: read_u64(&args[8..16])?,
            expiry_slot: read_u64(&args[16..24])?, max_input: amount, min_output: amount, max_fee: 0,
        }, Clock::get()?.slot, &args[24..])?)
    } else { None };
    let transfer = transfer_checked(token_program.key, source.key, mint.key, destination.key, authority.key, &[], amount, admitted.decimals)?;
    let infos = [source.clone(), mint.clone(), destination.clone(), authority.clone(), token_program.clone()];
    if withdrawal {
        invoke_signed(&transfer, &infos, &[&[PROFILE_SEED, owner.key.as_ref(), &[bump]]])?;
    } else {
        // Deliberately no profile signer seeds on the deposit path.
        invoke(&transfer, &infos)?;
    }
    let wallet_after = custody_account(wallet_token, mint.key, owner.key, token_program.key)?;
    let profile_after = custody_account(profile_token, mint.key, profile.key, token_program.key)?;
    let (source_before, source_after, dest_before, dest_after) = if withdrawal {
        (profile_before, profile_after, wallet_before, wallet_after)
    } else { (wallet_before, wallet_after, profile_before, profile_after) };
    if source_before.checked_sub(source_after) != Some(amount) || dest_after.checked_sub(dest_before) != Some(amount) {
        return Err(ProgramError::Custom(AMOUNT_MISMATCH));
    }
    if let Some(next) = next_nonce { commit_nonce(profile, next)?; }
    let event: &[u8] = if withdrawal { b"CF_CUSTODY_WITHDRAW_1" } else { b"CF_CUSTODY_DEPOSIT_1" };
    sol_log_data(&[event, owner.key.as_ref(), profile.key.as_ref(), mint.key.as_ref(),
        source.key.as_ref(), destination.key.as_ref(), &amount.to_le_bytes()]);
    Ok(())
}
