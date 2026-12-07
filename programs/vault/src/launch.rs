//! Atomic local launch template. All authorities and program targets are fixed;
//! the creator supplies only bounded display metadata and a unique mint nonce.
use super::market;
use counterflow_bonding_curve::SUPPLY;
use counterflow_runtime_common::{HOOK_ID, INIT_HOOK, POLICY_SEED, VAULT_ID, check_system, create_pda};
use solana_program::{
    account_info::AccountInfo, entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction}, log::sol_log_data, program::invoke,
    program_error::ProgramError, program_pack::Pack, pubkey::Pubkey, rent::Rent, sysvar::Sysvar,
};
use spl_token_2022_interface::{
    extension::{BaseStateWithExtensions, ExtensionType, StateWithExtensions, metadata_pointer, transfer_hook},
    instruction::{initialize_mint2, mint_to_checked}, state::Mint,
};
use spl_token_metadata_interface::{instruction as metadata_instruction, state::TokenMetadata};
use spl_transfer_hook_interface::get_extra_account_metas_address;

const MINT_SEED: &[u8] = b"cf-launch-mint";

struct Metadata<'a> { nonce: &'a [u8], name: &'a str, symbol: &'a str, uri: &'a str }

fn metadata(args: &[u8]) -> Result<Metadata<'_>, ProgramError> {
    let invalid = ProgramError::InvalidInstructionData;
    if args.len() < 36 { return Err(invalid); }
    let name_len = usize::from(args[32]);
    let symbol_len = usize::from(args[33]);
    let uri_len = usize::from(u16::from_le_bytes([args[34], args[35]]));
    if !(1..=32).contains(&name_len) || !(2..=10).contains(&symbol_len)
        || !(1..=200).contains(&uri_len) || args.len() != 36 + name_len + symbol_len + uri_len
    { return Err(invalid); }
    let name = std::str::from_utf8(&args[36..36 + name_len]).map_err(|_| invalid.clone())?;
    let symbol = std::str::from_utf8(&args[36 + name_len..36 + name_len + symbol_len]).map_err(|_| invalid.clone())?;
    let uri = std::str::from_utf8(&args[36 + name_len + symbol_len..]).map_err(|_| invalid.clone())?;
    if name.trim() != name || name.chars().any(char::is_control)
        || !symbol.bytes().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        || !uri.is_ascii() || uri.bytes().any(|c| c.is_ascii_whitespace() || c.is_ascii_control())
        || !["https://", "ipfs://", "ar://"].iter().any(|prefix| uri.starts_with(prefix) && uri.len() > prefix.len())
    { return Err(invalid); }
    Ok(Metadata { nonce: &args[..32], name, symbol, uri })
}

pub(super) fn initialize(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [creator, mint, market_account, quote_mint, base_vault, quote_vault, extra, policy,
        hook, vault, base_token, quote_token, system, associated] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let meta = metadata(args)?;
    if !creator.is_signer { return Err(ProgramError::MissingRequiredSignature); }
    check_system(system)?;
    for (info, expected) in [(hook, HOOK_ID), (vault, VAULT_ID),
        (base_token, market::BASE_TOKEN), (quote_token, market::QUOTE_TOKEN),
        (associated, spl_associated_token_account_interface::program::ID)] {
        if info.key != &expected || !info.executable { return Err(ProgramError::IncorrectProgramId); }
    }
    let (expected_mint, bump) = Pubkey::find_program_address(&[MINT_SEED, creator.key.as_ref(), meta.nonce], &VAULT_ID);
    if mint.key != &expected_mint
        || market_account.key != &market::market_address(mint.key, quote_mint.key).0
        || base_vault.key != &market::associated_token(market_account.key, mint.key, &market::BASE_TOKEN)
        || quote_vault.key != &market::associated_token(market_account.key, quote_mint.key, &market::QUOTE_TOKEN)
        || extra.key != &get_extra_account_metas_address(mint.key, &HOOK_ID)
        || policy.key != &Pubkey::find_program_address(&[POLICY_SEED, mint.key.as_ref()], &HOOK_ID).0
    { return Err(ProgramError::InvalidSeeds); }
    if quote_mint.owner != &market::QUOTE_TOKEN { return Err(ProgramError::IncorrectProgramId); }
    let quote = spl_token_interface::state::Mint::unpack(&quote_mint.try_borrow_data()?)?;
    if quote.decimals != market::DECIMALS { return Err(ProgramError::InvalidAccountData); }
    if [creator, mint, market_account, base_vault, quote_vault, extra, policy].iter().any(|a| !a.is_writable) {
        return Err(ProgramError::InvalidArgument);
    }

    let mint_len = ExtensionType::try_calculate_account_len::<Mint>(&[ExtensionType::TransferHook, ExtensionType::MetadataPointer])?;
    create_pda(creator, mint, system, &market::BASE_TOKEN, mint_len,
        &[MINT_SEED, creator.key.as_ref(), meta.nonce, &[bump]])?;
    invoke(&transfer_hook::instruction::initialize(&market::BASE_TOKEN, mint.key, None, Some(HOOK_ID))?,
        &[mint.clone(), base_token.clone()])?;
    invoke(&metadata_pointer::instruction::initialize(&market::BASE_TOKEN, mint.key, None, Some(*mint.key))?,
        &[mint.clone(), base_token.clone()])?;
    invoke(&initialize_mint2(&market::BASE_TOKEN, mint.key, creator.key, None, market::DECIMALS)?,
        &[mint.clone(), base_token.clone()])?;

    // Token-2022 grows the mint for variable-length metadata. Fund the exact new
    // rent first, while retaining only the fixed extension length for init_mint.
    let token_metadata = TokenMetadata { update_authority: Some(*creator.key).try_into()?, mint: *mint.key,
        name: meta.name.into(), symbol: meta.symbol.into(), uri: meta.uri.into(), additional_metadata: vec![] };
    let metadata_len = StateWithExtensions::<Mint>::unpack(&mint.try_borrow_data()?)?
        .try_get_new_account_len_for_variable_len_extension(&token_metadata)?;
    let top_up = Rent::get()?.minimum_balance(metadata_len).saturating_sub(mint.lamports());
    if top_up != 0 {
        invoke(&solana_system_interface::instruction::transfer(creator.key, mint.key, top_up),
            &[creator.clone(), mint.clone(), system.clone()])?;
    }
    invoke(&metadata_instruction::initialize(&market::BASE_TOKEN, mint.key, creator.key, mint.key, creator.key,
        token_metadata.name, token_metadata.symbol, token_metadata.uri),
        &[mint.clone(), creator.clone(), base_token.clone()])?;
    invoke(&metadata_instruction::update_authority(&market::BASE_TOKEN, mint.key, creator.key, Default::default()),
        &[mint.clone(), creator.clone(), base_token.clone()])?;

    invoke(&Instruction { program_id: HOOK_ID, data: INIT_HOOK.to_vec(), accounts: vec![
        AccountMeta::new(*creator.key, true), AccountMeta::new_readonly(*mint.key, false),
        AccountMeta::new(*extra.key, false), AccountMeta::new(*policy.key, false),
        AccountMeta::new_readonly(VAULT_ID, false), AccountMeta::new_readonly(*system.key, false),
    ] }, &[creator.clone(), mint.clone(), extra.clone(), policy.clone(), vault.clone(), system.clone(), hook.clone()])?;

    for (token_mint, token_vault, token_program) in [(mint, base_vault, base_token), (quote_mint, quote_vault, quote_token)] {
        invoke(&spl_associated_token_account_interface::instruction::create_associated_token_account_idempotent(
            creator.key, market_account.key, token_mint.key, token_program.key),
            &[creator.clone(), token_vault.clone(), market_account.clone(), token_mint.clone(),
                system.clone(), token_program.clone(), associated.clone()])?;
    }
    invoke(&mint_to_checked(&market::BASE_TOKEN, mint.key, base_vault.key, creator.key, &[], SUPPLY, market::DECIMALS)?,
        &[mint.clone(), base_vault.clone(), creator.clone(), base_token.clone()])?;
    // Reuse the v3 initializer: issuer is the signer, reserve state starts at
    // zero, the full fixed supply backs the curve, and mint authority is revoked.
    market::initialize(&[creator.clone(), market_account.clone(), mint.clone(), quote_mint.clone(),
        base_vault.clone(), quote_vault.clone(), base_token.clone(), system.clone()])?;
    sol_log_data(&[b"CF_LAUNCH_1", market_account.key.as_ref(), mint.key.as_ref(), quote_mint.key.as_ref(),
        creator.key.as_ref(), meta.nonce, meta.name.as_bytes(), meta.symbol.as_bytes(), meta.uri.as_bytes()]);
    Ok(())
}

pub const ATTEST_SEED: &[u8] = b"cf-attest";
const ATTEST_DOMAIN: &[u8; 8] = b"CFATT001";
const ATTEST_LEN: usize = 8 + 32 + 32 + 4;

/// Accounts: [creator (signer, w), creator profile, market (w), attestation (w), system].
/// Args: ML-DSA proof (`counterflow.attest`). One attestation per market, by its recorded creator.
pub(super) fn attest(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [creator, profile, market_account, attestation, system] = accounts else { return Err(ProgramError::NotEnoughAccountKeys); };
    if args.len() != counterflow_authorization::SIGNATURE_BYTES { return Err(ProgramError::InvalidInstructionData); }
    let state = market::Market::load(market_account)?;
    if creator.key != &state.creator { return Err(ProgramError::IllegalOwner); }
    super::check_profile_identity(creator, profile)?;
    let key_epoch = {
        let active = profile.try_borrow_data()?;
        super::check_active_profile(&active, &creator.key.to_bytes())?;
        let key_epoch = super::profile_epoch(&active);
        counterflow_authorization::AttestIntent {
            deployment: active[40..72].try_into().map_err(|_| ProgramError::InvalidAccountData)?,
            program: VAULT_ID.to_bytes(),
            creator: creator.key.to_bytes(),
            profile: profile.key.to_bytes(),
            market: market_account.key.to_bytes(),
            mint: state.base_mint.to_bytes(),
            key_epoch,
        }
        .verify(&active[super::KEY_END..], args)
        .map_err(super::proof_error)?;
        key_epoch
    };
    let (expected, bump) = Pubkey::find_program_address(&[ATTEST_SEED, market_account.key.as_ref()], &VAULT_ID);
    if attestation.key != &expected { return Err(ProgramError::InvalidSeeds); }
    create_pda(creator, attestation, system, &VAULT_ID, ATTEST_LEN, &[ATTEST_SEED, market_account.key.as_ref(), &[bump]])?;
    let mut data = attestation.try_borrow_mut_data()?;
    data[..8].copy_from_slice(ATTEST_DOMAIN);
    data[8..40].copy_from_slice(market_account.key.as_ref());
    data[40..72].copy_from_slice(creator.key.as_ref());
    data[72..76].copy_from_slice(&key_epoch.to_le_bytes());
    sol_log_data(&[b"CF_ATTEST_1", market_account.key.as_ref(), creator.key.as_ref(), &key_epoch.to_le_bytes()]);
    Ok(())
}
