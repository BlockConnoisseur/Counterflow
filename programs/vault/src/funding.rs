//! Canonical native quote funding. Deposits never sign for the profile; only the
//! independently authorized withdrawal path can spend its quote token account.
use super::{check_active_profile, check_profile_identity, checked_hook_account, checked_hook_mint,
    commit_nonce, market::{self, Market}, read_u64, verify_intent};
use counterflow_authorization::{Context, Operation, SIGNATURE_BYTES};
use counterflow_runtime_common::{PROFILE_SEED, VAULT_ID, check_system};
use solana_program::{account_info::AccountInfo, clock::Clock, entrypoint::ProgramResult,
    log::sol_log_data, program::{invoke, invoke_signed}, program_error::ProgramError,
    program_pack::Pack, pubkey::Pubkey, sysvar::Sysvar};
use spl_token_interface::{instruction::transfer_checked, state::{Account as QuoteAccount, Mint as QuoteMint}};

fn context(owner: &AccountInfo<'_>, profile: &AccountInfo<'_>, market_account: &AccountInfo<'_>,
    base_mint: &AccountInfo<'_>, quote_mint: &AccountInfo<'_>, base_token: &AccountInfo<'_>, quote_token: &AccountInfo<'_>,
) -> Result<u8, ProgramError> {
    let bump = check_profile_identity(owner, profile)?;
    check_active_profile(&profile.try_borrow_data()?, &owner.key.to_bytes())?;
    let state = Market::load(market_account)?;
    if state.base_mint != *base_mint.key || state.quote_mint != *quote_mint.key
        || market_account.key != &market::market_address(base_mint.key, quote_mint.key).0
    { return Err(ProgramError::InvalidSeeds); }
    if base_token.key != &market::BASE_TOKEN || !base_token.executable
        || quote_token.key != &market::QUOTE_TOKEN || !quote_token.executable
        || quote_mint.owner != &market::QUOTE_TOKEN
    { return Err(ProgramError::IncorrectProgramId); }
    let base = checked_hook_mint(base_mint)?;
    let quote = QuoteMint::unpack(&quote_mint.try_borrow_data()?)?;
    if base.decimals != market::DECIMALS || base.mint_authority.is_some() || quote.decimals != market::DECIMALS {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(bump)
}

fn quote_account(account: &AccountInfo<'_>, mint: &Pubkey, authority: &Pubkey) -> Result<QuoteAccount, ProgramError> {
    if account.key != &market::associated_token(authority, mint, &market::QUOTE_TOKEN) || !account.is_writable {
        return Err(ProgramError::InvalidSeeds);
    }
    let state = market::quote_account(account, mint)?;
    if state.owner != *authority || state.delegate.is_some() || state.close_authority.is_some() {
        return Err(ProgramError::IllegalOwner);
    }
    Ok(state)
}

pub(super) fn prepare_accounts(accounts: &[AccountInfo<'_>]) -> ProgramResult {
    let [owner, profile, market_account, base_mint, quote_mint, wallet_base, wallet_quote,
        profile_base, profile_quote, base_token, quote_token, system, associated] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    context(owner, profile, market_account, base_mint, quote_mint, base_token, quote_token)?;
    check_system(system)?;
    if associated.key != &spl_associated_token_account_interface::program::ID || !associated.executable {
        return Err(ProgramError::IncorrectProgramId);
    }
    for (account, mint, authority, token) in [
        (wallet_base, base_mint, owner, base_token), (wallet_quote, quote_mint, owner, quote_token),
        (profile_base, base_mint, profile, base_token), (profile_quote, quote_mint, profile, quote_token),
    ] {
        if account.key != &market::associated_token(authority.key, mint.key, token.key) || !account.is_writable {
            return Err(ProgramError::InvalidSeeds);
        }
        invoke(&spl_associated_token_account_interface::instruction::create_associated_token_account_idempotent(
            owner.key, authority.key, mint.key, token.key),
            &[owner.clone(), account.clone(), authority.clone(), mint.clone(), system.clone(), token.clone(), associated.clone()])?;
        if token.key == &market::QUOTE_TOKEN {
            quote_account(account, mint.key, authority.key)?;
        } else {
            let state = checked_hook_account(account, mint.key)?;
            if state.owner != *authority.key || state.delegate.is_some() || state.close_authority.is_some() || state.is_native.is_some() {
                return Err(ProgramError::IllegalOwner);
            }
        }
    }
    Ok(())
}

pub(super) fn deposit(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    if args.len() != 8 { return Err(ProgramError::InvalidInstructionData); }
    move_quote(accounts, args, false)
}

pub(super) fn withdraw(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    if args.len() != 24 + SIGNATURE_BYTES { return Err(ProgramError::InvalidInstructionData); }
    move_quote(accounts, args, true)
}

fn move_quote(accounts: &[AccountInfo<'_>], args: &[u8], withdrawal: bool) -> ProgramResult {
    let [owner, profile, market_account, base_mint, quote_mint, wallet_quote, profile_quote, base_token, quote_token] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let bump = context(owner, profile, market_account, base_mint, quote_mint, base_token, quote_token)?;
    let amount = read_u64(&args[..8])?;
    if amount == 0 { return Err(ProgramError::InvalidInstructionData); }
    let wallet_before = quote_account(wallet_quote, quote_mint.key, owner.key)?.amount;
    let profile_before = quote_account(profile_quote, quote_mint.key, profile.key)?.amount;
    let (source, destination, authority) = if withdrawal { (profile_quote, wallet_quote, profile) } else { (wallet_quote, profile_quote, owner) };
    let next_nonce = if withdrawal {
        if !profile.is_writable { return Err(ProgramError::InvalidArgument); }
        Some(verify_intent(profile, Context {
            operation: Operation::Withdraw, deployment: [0; 32], program: VAULT_ID.to_bytes(),
            owner: owner.key.to_bytes(), profile: profile.key.to_bytes(), source: source.key.to_bytes(),
            destination: destination.key.to_bytes(), input_mint: quote_mint.key.to_bytes(), output_mint: quote_mint.key.to_bytes(),
            market: market_account.key.to_bytes(), epoch: 0, nonce: read_u64(&args[8..16])?,
            expiry_slot: read_u64(&args[16..24])?, max_input: amount, min_output: amount, max_fee: 0,
        }, Clock::get()?.slot, &args[24..])?)
    } else { None };
    let transfer = transfer_checked(&market::QUOTE_TOKEN, source.key, quote_mint.key, destination.key, authority.key, &[], amount, market::DECIMALS)?;
    let infos = [source.clone(), quote_mint.clone(), destination.clone(), authority.clone(), quote_token.clone()];
    if withdrawal {
        invoke_signed(&transfer, &infos, &[&[PROFILE_SEED, owner.key.as_ref(), &[bump]]])?;
    } else {
        // Deliberately no profile signer seeds on the ordinary deposit path.
        invoke(&transfer, &infos)?;
    }
    let wallet_after = quote_account(wallet_quote, quote_mint.key, owner.key)?.amount;
    let profile_after = quote_account(profile_quote, quote_mint.key, profile.key)?.amount;
    let (source_before, source_after, dest_before, dest_after) = if withdrawal {
        (profile_before, profile_after, wallet_before, wallet_after)
    } else { (wallet_before, wallet_after, profile_before, profile_after) };
    if source_before.checked_sub(source_after) != Some(amount) || dest_after.checked_sub(dest_before) != Some(amount) {
        return Err(ProgramError::Custom(109));
    }
    if let Some(next) = next_nonce { commit_nonce(profile, next)?; }
    let event: &[u8] = if withdrawal { b"CF_QUOTE_WITHDRAW_1" } else { b"CF_QUOTE_DEPOSIT_1" };
    sol_log_data(&[event, market_account.key.as_ref(), owner.key.as_ref(), profile.key.as_ref(), quote_mint.key.as_ref(),
        source.key.as_ref(), destination.key.as_ref(), &amount.to_le_bytes()]);
    Ok(())
}
