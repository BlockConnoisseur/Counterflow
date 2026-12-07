//! Fee-funded payouts. Holder roots are immutable but their publisher remains trusted
//! for off-chain eligibility/finality; Merkle verification does not prove the indexer.
use super::market::*;
use super::{HookedTransfer, check_profile, checked_hook_account, checked_hook_mint, read_u64};
use counterflow_bonding_curve::fees::allocate;
use counterflow_runtime_common::{MARKET_SEED, VAULT_ID, create_pda};
use solana_program::{account_info::AccountInfo, clock::Clock, entrypoint::ProgramResult,
    program::invoke_signed, program_error::ProgramError, pubkey::Pubkey, sysvar::Sysvar, log::sol_log_data};
use solana_sha256_hasher::hashv;
use counterflow_authorization::{EPOCH_TERMS, EpochIntent, SIGNATURE_BYTES};

pub const EPOCH_SEED: &[u8] = b"cf-reward-epoch";
/// Publicly known local fixture treasury. Never valid in a `production` build.
pub const FIXTURE_TREASURY: Pubkey = Pubkey::new_from_array([73; 32]);
/// Protocol-fee recipient, fixed at compile time from `COUNTERFLOW_PROTOCOL_TREASURY` (base58).
/// Like every claimant it is paid only into its own active protected (ML-DSA) profile.
pub const TREASURY: Pubkey = match option_env!("COUNTERFLOW_PROTOCOL_TREASURY") {
    Some(key) => Pubkey::from_str_const(key),
    None => FIXTURE_TREASURY,
};
pub const CLAIM_SEED: &[u8] = b"cf-holder-claim";
/// Publicly known local fixture identity. Never valid in a `production` build.
pub const FIXTURE_PUBLISHER: Pubkey = solana_program::pubkey!("92CudvFbL7Tyw2RkWC7NU1ehdNBSjy8FEG1TsJaN8wgz");
/// Reward-root publisher, fixed at compile time from `COUNTERFLOW_REWARD_PUBLISHER`
/// (base58). Without it, development builds use the fixture identity.
pub const PUBLISHER: Pubkey = match option_env!("COUNTERFLOW_REWARD_PUBLISHER") {
    Some(key) => Pubkey::from_str_const(key),
    None => FIXTURE_PUBLISHER,
};
const fn same_key(a: &Pubkey, b: &Pubkey) -> bool {
    let (a, b) = (a.as_array(), b.as_array());
    let mut i = 0;
    while i < 32 { if a[i] != b[i] { return false; } i += 1; }
    true
}
// A release build must name a reviewed publisher and may never fall back to the fixture.
#[cfg(feature = "production")]
const _: () = {
    assert!(option_env!("COUNTERFLOW_REWARD_PUBLISHER").is_some(), "production builds require COUNTERFLOW_REWARD_PUBLISHER");
    assert!(!same_key(&PUBLISHER, &FIXTURE_PUBLISHER), "production builds must not use the public fixture reward publisher");
    assert!(option_env!("COUNTERFLOW_PROTOCOL_TREASURY").is_some() && !same_key(&TREASURY, &FIXTURE_TREASURY),
        "production builds require COUNTERFLOW_PROTOCOL_TREASURY");
    assert!(!same_key(&TREASURY, &PUBLISHER), "the protocol treasury and reward publisher must differ");
    assert!(option_env!("COUNTERFLOW_VAULT_ID").is_some() && option_env!("COUNTERFLOW_HOOK_ID").is_some(),
        "production builds require COUNTERFLOW_VAULT_ID and COUNTERFLOW_HOOK_ID");
    assert!(!same_key(&counterflow_runtime_common::VAULT_ID, &counterflow_runtime_common::FIXTURE_VAULT_ID)
        && !same_key(&counterflow_runtime_common::HOOK_ID, &counterflow_runtime_common::FIXTURE_HOOK_ID),
        "production builds must not use the fixture program identities");
};
#[cfg(not(feature = "production"))]
const _: bool = same_key(&PUBLISHER, &FIXTURE_PUBLISHER);
const EPOCH_LEN: usize = 152;
const EPOCH_DOMAIN: &[u8; 8] = b"CFEPOCH1";
const CLAIM_DOMAIN: &[u8; 8] = b"CFCLAIM1";
const MIN_PERIOD: u64 = 150;

fn invalid() -> ProgramError { ProgramError::InvalidAccountData }
fn checked_add(a: u64, b: u64) -> Result<u64, ProgramError> { a.checked_add(b).ok_or(invalid()) }
fn checked_sub(a: u64, b: u64) -> Result<u64, ProgramError> { a.checked_sub(b).ok_or(invalid()) }

/// Publication reserves only collected holder fees; no reserve, creator or protocol spend.
/// The publisher's Ed25519 signature alone is not enough: it must also hold an active vault
/// profile, whose ML-DSA key signs the exact epoch terms (`counterflow.epoch`).
pub(super) fn publish(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [publisher, publisher_profile, market, epoch, system] = accounts else { return Err(ProgramError::NotEnoughAccountKeys); };
    if publisher.key != &PUBLISHER || !publisher.is_signer { return Err(ProgramError::MissingRequiredSignature); }
    if args.len() != EPOCH_TERMS + SIGNATURE_BYTES || args[32..64] == [0; 32] || args[64..96] == [0; 32] { return Err(ProgramError::InvalidInstructionData); }
    super::check_profile_identity(publisher, publisher_profile)?;
    {
        let active = publisher_profile.try_borrow_data()?;
        super::check_active_profile(&active, &publisher.key.to_bytes())?;
        EpochIntent {
            deployment: active[40..72].try_into().map_err(|_| invalid())?,
            program: VAULT_ID.to_bytes(),
            publisher: publisher.key.to_bytes(),
            profile: publisher_profile.key.to_bytes(),
            market: market.key.to_bytes(),
            key_epoch: super::profile_epoch(&active),
            terms: args[..EPOCH_TERMS].try_into().map_err(|_| invalid())?,
        }
        .verify(&active[super::KEY_END..], &args[EPOCH_TERMS..])
        .map_err(super::proof_error)?;
    }
    let args = &args[..EPOCH_TERMS];
    let start = read_u64(&args[..8])?;
    let end = read_u64(&args[8..16])?;
    let quote = read_u64(&args[16..24])?;
    let base = read_u64(&args[24..32])?;
    let mut state = Market::load(market)?;
    if market_address(&state.base_mint, &state.quote_mint).0 != *market.key
        || start != state.ledger.epoch_end || checked_sub(end, start)? < MIN_PERIOD
        || checked_add(end, 32)? > Clock::get()?.slot || (quote == 0 && base == 0) { return Err(invalid()); }
    let available_quote = checked_sub(checked_sub(allocate(state.ledger.quote_fees).holders, state.ledger.holder_quote_paid)?, state.ledger.holder_quote_reserved)?;
    let available_base = checked_sub(checked_sub(allocate(state.ledger.base_fees).holders, state.ledger.holder_base_paid)?, state.ledger.holder_base_reserved)?;
    if quote > available_quote || base > available_base { return Err(ProgramError::InsufficientFunds); }
    let end_bytes = end.to_le_bytes();
    let (expected, bump) = Pubkey::find_program_address(&[EPOCH_SEED, market.key.as_ref(), &end_bytes], &VAULT_ID);
    if epoch.key != &expected { return Err(ProgramError::InvalidSeeds); }
    create_pda(publisher, epoch, system, &VAULT_ID, EPOCH_LEN, &[EPOCH_SEED, market.key.as_ref(), &end_bytes, &[bump]])?;
    let mut data = epoch.try_borrow_mut_data()?;
    data[..8].copy_from_slice(EPOCH_DOMAIN);
    data[8..40].copy_from_slice(market.key.as_ref());
    data[40..72].copy_from_slice(&args[32..64]);
    data[72..104].copy_from_slice(&args[..32]);
    data[104..120].fill(0);
    data[120..152].copy_from_slice(&args[64..96]);
    drop(data);
    state.ledger.holder_quote_reserved = checked_add(state.ledger.holder_quote_reserved, quote)?;
    state.ledger.holder_base_reserved = checked_add(state.ledger.holder_base_reserved, base)?;
    state.ledger.epoch_end = end;
    state.store(market)?;
    sol_log_data(&[b"CF_EPOCH_1", market.key.as_ref(), epoch.key.as_ref(), args]);
    Ok(())
}

pub(super) fn claim_creator(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    if accounts.len() != 18 || args.len() != 16 { return Err(ProgramError::InvalidInstructionData); }
    let mut state = Market::load(&accounts[2])?;
    if accounts[0].key != &state.creator { return Err(ProgramError::IllegalOwner); }
    // Counter preconditions make a duplicate/stale signed transaction fail even after new fees.
    if read_u64(&args[..8])? != state.ledger.creator_quote_paid || read_u64(&args[8..])? != state.ledger.creator_base_paid {
        return Err(ProgramError::Custom(120));
    }
    let quote = checked_sub(allocate(state.ledger.quote_fees).creator, state.ledger.creator_quote_paid)?;
    let base = checked_sub(allocate(state.ledger.base_fees).creator, state.ledger.creator_base_paid)?;
    if quote == 0 && base == 0 { return Err(ProgramError::Custom(121)); }
    state.ledger.creator_quote_paid = checked_add(state.ledger.creator_quote_paid, quote)?;
    state.ledger.creator_base_paid = checked_add(state.ledger.creator_base_paid, base)?;
    payout(accounts, state, quote, base)?;
    sol_log_data(&[b"CF_CREATOR_1", accounts[2].key.as_ref(), accounts[0].key.as_ref(), &quote.to_le_bytes(), &base.to_le_bytes()]);
    Ok(())
}

/// The protocol share, paid only to the treasury's own active protected profile (like creator fees).
pub(super) fn claim_protocol(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    if accounts.len() != 18 || args.len() != 16 { return Err(ProgramError::InvalidInstructionData); }
    let mut state = Market::load(&accounts[2])?;
    if accounts[0].key != &TREASURY { return Err(ProgramError::IllegalOwner); }
    if read_u64(&args[..8])? != state.ledger.protocol_quote_paid || read_u64(&args[8..])? != state.ledger.protocol_base_paid {
        return Err(ProgramError::Custom(120));
    }
    let quote = checked_sub(allocate(state.ledger.quote_fees).protocol, state.ledger.protocol_quote_paid)?;
    let base = checked_sub(allocate(state.ledger.base_fees).protocol, state.ledger.protocol_base_paid)?;
    if quote == 0 && base == 0 { return Err(ProgramError::Custom(121)); }
    state.ledger.protocol_quote_paid = checked_add(state.ledger.protocol_quote_paid, quote)?;
    state.ledger.protocol_base_paid = checked_add(state.ledger.protocol_base_paid, base)?;
    payout(accounts, state, quote, base)?;
    sol_log_data(&[b"CF_PROTOCOL_1", accounts[2].key.as_ref(), accounts[0].key.as_ref(), &quote.to_le_bytes(), &base.to_le_bytes()]);
    Ok(())
}

pub(super) fn claim_holder(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    if accounts.len() != 20 || args.len() < 24 || (args.len() - 24) % 32 != 0 || args.len() > 24 + 20 * 32 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let (pay_accounts, tail) = accounts.split_at(18);
    let [epoch, receipt] = tail else { return Err(ProgramError::NotEnoughAccountKeys); };
    let owner = &accounts[0];
    let market = &accounts[2];
    let system = &accounts[16];
    let mut state = Market::load(market)?;
    if owner.key == &state.creator || owner.key == &PUBLISHER || owner.key == &TREASURY || owner.key == market.key { return Err(ProgramError::IllegalOwner); }
    let end = read_u64(&args[..8])?;
    let quote = read_u64(&args[8..16])?;
    let base = read_u64(&args[16..24])?;
    if quote == 0 && base == 0 { return Err(ProgramError::Custom(121)); }
    let end_bytes = end.to_le_bytes();
    if epoch.owner != &VAULT_ID || !epoch.is_writable || *epoch.key != Pubkey::find_program_address(&[EPOCH_SEED, market.key.as_ref(), &end_bytes], &VAULT_ID).0 {
        return Err(ProgramError::InvalidSeeds);
    }
    let mut data = epoch.try_borrow_mut_data()?;
    if data.len() != EPOCH_LEN || &data[..8] != EPOCH_DOMAIN || data[8..40] != market.key.to_bytes() || read_u64(&data[80..88])? != end { return Err(invalid()); }
    let mut hash = hashv(&[b"counterflow.holder.leaf.v1", market.key.as_ref(), &end_bytes, owner.key.as_ref(), &args[8..24]]).to_bytes();
    for sibling in args[24..].chunks_exact(32) {
        hash = if hash.as_slice() < sibling { hashv(&[b"counterflow.holder.node.v1", &hash, sibling]) }
            else { hashv(&[b"counterflow.holder.node.v1", sibling, &hash]) }.to_bytes();
    }
    if data[40..72] != hash { return Err(ProgramError::Custom(122)); }
    let paid_quote = checked_add(read_u64(&data[104..112])?, quote)?;
    let paid_base = checked_add(read_u64(&data[112..120])?, base)?;
    if paid_quote > read_u64(&data[88..96])? || paid_base > read_u64(&data[96..104])? { return Err(ProgramError::InsufficientFunds); }
    let (expected, bump) = Pubkey::find_program_address(&[CLAIM_SEED, epoch.key.as_ref(), owner.key.as_ref()], &VAULT_ID);
    if receipt.key != &expected { return Err(ProgramError::InvalidSeeds); }
    create_pda(owner, receipt, system, &VAULT_ID, 88, &[CLAIM_SEED, epoch.key.as_ref(), owner.key.as_ref(), &[bump]])?;
    let mut record = receipt.try_borrow_mut_data()?;
    record[..8].copy_from_slice(CLAIM_DOMAIN);
    record[8..40].copy_from_slice(epoch.key.as_ref());
    record[40..72].copy_from_slice(owner.key.as_ref());
    record[72..88].copy_from_slice(&args[8..24]);
    drop(record);
    data[104..112].copy_from_slice(&paid_quote.to_le_bytes());
    data[112..120].copy_from_slice(&paid_base.to_le_bytes());
    drop(data);
    state.ledger.holder_quote_paid = checked_add(state.ledger.holder_quote_paid, quote)?;
    state.ledger.holder_base_paid = checked_add(state.ledger.holder_base_paid, base)?;
    state.ledger.holder_quote_reserved = checked_sub(state.ledger.holder_quote_reserved, quote)?;
    state.ledger.holder_base_reserved = checked_sub(state.ledger.holder_base_reserved, base)?;
    payout(pay_accounts, state, quote, base)?;
    sol_log_data(&[b"CF_HOLDER_1", market.key.as_ref(), epoch.key.as_ref(), owner.key.as_ref(), &quote.to_le_bytes(), &base.to_le_bytes()]);
    Ok(())
}

/// Reward harvest can only deposit into the beneficiary's canonical active protected profile.
/// It never signs a user withdrawal and cannot select another recipient.
fn payout(accounts: &[AccountInfo<'_>], next: Market, quote: u64, base: u64) -> ProgramResult {
    let [owner, profile, market, base_mint, quote_mint, base_dest, quote_dest, base_vault, quote_vault,
        permit, extra, policy, hook, vault, base_token, quote_token, system, associated] = accounts else { return Err(ProgramError::NotEnoughAccountKeys); };
    check_profile(owner, profile)?;
    super::check_active_profile(&profile.try_borrow_data()?, &owner.key.to_bytes())?;
    let before = Market::load(market)?;
    let (expected, bump) = market_address(base_mint.key, quote_mint.key);
    if market.key != &expected || before.base_mint != *base_mint.key || before.quote_mint != *quote_mint.key
        || base_dest.key != &associated_token(profile.key, base_mint.key, &BASE_TOKEN)
        || quote_dest.key != &associated_token(profile.key, quote_mint.key, &QUOTE_TOKEN) { return Err(ProgramError::InvalidSeeds); }
    if quote_token.key != &QUOTE_TOKEN || !quote_token.executable || base_token.key != &BASE_TOKEN || !base_token.executable
        || associated.key != &spl_associated_token_account_interface::program::ID || !associated.executable { return Err(ProgramError::IncorrectProgramId); }
    checked_hook_mint(base_mint)?;
    // Account creation is part of the atomic claim, including pre-funded canonical addresses.
    for (destination, mint, token) in [(base_dest, base_mint, base_token), (quote_dest, quote_mint, quote_token)] {
        if destination.data_is_empty() {
            solana_program::program::invoke(&spl_associated_token_account_interface::instruction::create_associated_token_account_idempotent(
                owner.key, profile.key, mint.key, token.key),
                &[owner.clone(), destination.clone(), profile.clone(), mint.clone(), system.clone(), token.clone(), associated.clone()])?;
        }
    }
    let b = checked_hook_account(base_dest, base_mint.key)?;
    let q = quote_account(quote_dest, quote_mint.key)?;
    if b.owner != *profile.key || q.owner != *profile.key || b.delegate.is_some() || q.delegate.is_some()
        || b.close_authority.is_some() || q.close_authority.is_some() { return Err(ProgramError::IllegalOwner); }
    let (old_base, old_quote) = before.validate_vaults(market.key, base_vault, quote_vault)?;
    let seeds = [MARKET_SEED, base_mint.key.as_ref(), quote_mint.key.as_ref(), &[bump]];
    if base != 0 {
        HookedTransfer { payer: owner, source: base_vault, mint: base_mint, destination: base_dest,
            authority: market, permit, extra, policy, hook, vault, token: base_token, system }
            .execute(base, DECIMALS, checked_add(Clock::get()?.slot, 1)?, &[&seeds])?;
    }
    if quote != 0 {
        invoke_signed(&spl_token_interface::instruction::transfer_checked(&QUOTE_TOKEN, quote_vault.key, quote_mint.key,
            quote_dest.key, market.key, &[], quote, DECIMALS)?,
            &[quote_vault.clone(), quote_mint.clone(), quote_dest.clone(), market.clone(), quote_token.clone()], &[&seeds])?;
    }
    let (new_base, new_quote) = next.validate_vaults(market.key, base_vault, quote_vault)?;
    if old_base.checked_sub(new_base) != Some(base) || old_quote.checked_sub(new_quote) != Some(quote)
        || checked_hook_account(base_dest, base_mint.key)?.amount.checked_sub(b.amount) != Some(base)
        || quote_account(quote_dest, quote_mint.key)?.amount.checked_sub(q.amount) != Some(quote) { return Err(ProgramError::Custom(109)); }
    next.store(market)
}
