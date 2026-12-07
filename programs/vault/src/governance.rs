//! Program governance. Both Counterflow programs name one vault PDA as their upgrade authority.
//! That PDA signs a loader instruction only here, and only for a proposal that:
//! - the compiled governor approved with the ML-DSA key of its own active profile
//!   (an Ed25519 signature alone is never enough), and
//! - has waited out a compile-time timelock, so users can see it and leave first.
//! Execution is permissionless once due, and it upgrades only to the exact buffer bytes approved.
use counterflow_authorization::{SIGNATURE_BYTES, UpgradeAction, UpgradeIntent};
use counterflow_runtime_common::{HOOK_ID, VAULT_ID, create_pda};
use solana_program::{
    account_info::AccountInfo, clock::Clock, entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction}, log::sol_log_data, program::invoke_signed,
    program_error::ProgramError, pubkey::Pubkey, sysvar::{self, Sysvar},
};
use solana_sha256_hasher::hashv;

pub const LOADER: Pubkey = solana_program::pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");
pub const AUTHORITY_SEED: &[u8] = b"cf-upgrade-authority";
pub const PROPOSAL_SEED: &[u8] = b"cf-upgrade";
/// Publicly known local fixture governor. Never valid in a `production` build.
pub const FIXTURE_GOVERNOR: Pubkey = Pubkey::new_from_array([74; 32]);
/// Compile-time governor (`COUNTERFLOW_UPGRADE_GOVERNOR`, base58).
pub const GOVERNOR: Pubkey = match option_env!("COUNTERFLOW_UPGRADE_GOVERNOR") {
    Some(key) => Pubkey::from_str_const(key),
    None => FIXTURE_GOVERNOR,
};
/// Compile-time timelock (`COUNTERFLOW_UPGRADE_DELAY_SLOTS`). The 64-slot default is for tests only.
pub const DELAY_SLOTS: u64 = match option_env!("COUNTERFLOW_UPGRADE_DELAY_SLOTS") {
    Some(value) => super::recovery::parse_slots(value),
    None => 64,
};
/// About two days at 400 ms slots: long enough for users to notice a proposal and withdraw.
#[cfg_attr(not(feature = "production"), allow(dead_code))]
pub const MIN_PRODUCTION_DELAY_SLOTS: u64 = 432_000;
#[cfg(feature = "production")]
const _: () = {
    assert!(option_env!("COUNTERFLOW_UPGRADE_GOVERNOR").is_some() && !same_key(&GOVERNOR, &FIXTURE_GOVERNOR),
        "production builds require COUNTERFLOW_UPGRADE_GOVERNOR");
    assert!(!same_key(&GOVERNOR, &super::market_rewards::PUBLISHER) && !same_key(&GOVERNOR, &super::market_rewards::TREASURY),
        "the upgrade governor must differ from the reward publisher and the protocol treasury");
    assert!(DELAY_SLOTS >= MIN_PRODUCTION_DELAY_SLOTS, "production builds require COUNTERFLOW_UPGRADE_DELAY_SLOTS >= 432000 (~2 days)");
};
#[cfg_attr(not(feature = "production"), allow(dead_code))]
const fn same_key(a: &Pubkey, b: &Pubkey) -> bool {
    let (a, b) = (a.as_array(), b.as_array());
    let mut i = 0;
    while i < 32 { if a[i] != b[i] { return false; } i += 1; }
    true
}

const PROPOSAL_DOMAIN: &[u8; 8] = b"CFUPG001";
const PROPOSAL_LEN: usize = 8 + 1 + 3 * 32 + 8;
/// Loader v3 instruction indices (bincode u32) and the buffer header (state 1, Some(authority)).
const LOADER_UPGRADE: u32 = 3;
const LOADER_SET_AUTHORITY: u32 = 4;
const LOADER_EXTEND_CHECKED: u32 = 9;
const BUFFER_HEADER: usize = 37;
const PROGRAM_DATA_HEADER: usize = 45;
const MIN_EXTEND: u32 = 10_240;

fn invalid() -> ProgramError { ProgramError::InvalidAccountData }

pub fn authority() -> (Pubkey, u8) { Pubkey::find_program_address(&[AUTHORITY_SEED], &VAULT_ID) }

fn proposal_address(target: &Pubkey, buffer: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[PROPOSAL_SEED, target.as_ref(), buffer.as_ref()], &VAULT_ID)
}

/// SHA-256 of a loader buffer whose authority is already the governance PDA.
/// Nobody else can write to such a buffer, so the approved bytes cannot change before execution.
fn buffer_hash(buffer: &AccountInfo<'_>) -> Result<[u8; 32], ProgramError> {
    if buffer.owner != &LOADER { return Err(ProgramError::IllegalOwner); }
    let data = buffer.try_borrow_data()?;
    if data.len() <= BUFFER_HEADER || data[..4] != 1u32.to_le_bytes() || data[4] != 1 || data[5..37] != authority().0.to_bytes() {
        return Err(invalid());
    }
    Ok(hashv(&[&data]).to_bytes())
}

/// Verifies the governor's ML-DSA proof for one action, then consumes its profile nonce.
fn authorize(
    governor: &AccountInfo<'_>, profile: &AccountInfo<'_>, action: UpgradeAction,
    target: &Pubkey, buffer: &Pubkey, buffer_hash: [u8; 32], proof: &[u8],
) -> ProgramResult {
    if governor.key != &GOVERNOR { return Err(ProgramError::IllegalOwner); }
    super::check_profile(governor, profile)?;
    let mut state = profile.try_borrow_mut_data()?;
    super::check_active_profile(&state, &governor.key.to_bytes())?;
    let nonce = super::read_u64(&state[72..80])?;
    UpgradeIntent {
        action,
        deployment: state[40..72].try_into().map_err(|_| invalid())?,
        program: VAULT_ID.to_bytes(),
        governor: governor.key.to_bytes(),
        profile: profile.key.to_bytes(),
        target: target.to_bytes(),
        buffer: buffer.to_bytes(),
        buffer_hash,
        key_epoch: super::profile_epoch(&state),
        nonce,
    }
    .verify(&state[super::KEY_END..], proof)
    .map_err(super::proof_error)?;
    let next = nonce.checked_add(1).ok_or(super::proof_error(counterflow_authorization::AuthorizationError::NonceExhausted))?;
    state[72..80].copy_from_slice(&next.to_le_bytes());
    Ok(())
}

/// Accounts: [governor (signer, w), governor profile (w), target program, buffer, proposal (w), system].
/// Args: action (1 upgrade, 3 finalize) || ML-DSA proof. A finalize names the target as its buffer.
pub(super) fn propose(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [governor, profile, target, buffer, proposal, system] = accounts else { return Err(ProgramError::NotEnoughAccountKeys); };
    if args.len() != 1 + SIGNATURE_BYTES { return Err(ProgramError::InvalidInstructionData); }
    if target.key != &VAULT_ID && target.key != &HOOK_ID { return Err(ProgramError::IncorrectProgramId); }
    let (action, hash) = match args[0] {
        1 => (UpgradeAction::Upgrade, buffer_hash(buffer)?),
        3 if buffer.key == target.key => (UpgradeAction::Finalize, [0; 32]),
        _ => return Err(ProgramError::InvalidInstructionData),
    };
    authorize(governor, profile, action, target.key, buffer.key, hash, &args[1..])?;
    let (expected, bump) = proposal_address(target.key, buffer.key);
    if proposal.key != &expected { return Err(ProgramError::InvalidSeeds); }
    create_pda(governor, proposal, system, &VAULT_ID, PROPOSAL_LEN,
        &[PROPOSAL_SEED, target.key.as_ref(), buffer.key.as_ref(), &[bump]])?;
    let due = Clock::get()?.slot.checked_add(DELAY_SLOTS).ok_or(invalid())?;
    let mut data = proposal.try_borrow_mut_data()?;
    data[..8].copy_from_slice(PROPOSAL_DOMAIN);
    data[8] = action as u8;
    data[9..41].copy_from_slice(target.key.as_ref());
    data[41..73].copy_from_slice(buffer.key.as_ref());
    data[73..105].copy_from_slice(&hash);
    data[105..113].copy_from_slice(&due.to_le_bytes());
    sol_log_data(&[b"CF_UPGRADE_PROPOSED", &[action as u8], target.key.as_ref(), buffer.key.as_ref(), &hash, &due.to_le_bytes()]);
    Ok(())
}

struct Proposal { action: u8, target: Pubkey, buffer: Pubkey, hash: [u8; 32], due: u64 }

fn load(proposal: &AccountInfo<'_>) -> Result<Proposal, ProgramError> {
    if proposal.owner != &VAULT_ID || !proposal.is_writable { return Err(invalid()); }
    let data = proposal.try_borrow_data()?;
    if data.len() != PROPOSAL_LEN || &data[..8] != PROPOSAL_DOMAIN { return Err(invalid()); }
    let value = Proposal {
        action: data[8],
        target: Pubkey::new_from_array(data[9..41].try_into().map_err(|_| invalid())?),
        buffer: Pubkey::new_from_array(data[41..73].try_into().map_err(|_| invalid())?),
        hash: data[73..105].try_into().map_err(|_| invalid())?,
        due: super::read_u64(&data[105..113])?,
    };
    if proposal_address(&value.target, &value.buffer).0 != *proposal.key { return Err(ProgramError::InvalidSeeds); }
    Ok(value)
}

/// Accounts: [governor (signer, w), governor profile (w), proposal (w)]. Args: ML-DSA proof.
pub(super) fn cancel(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [governor, profile, proposal] = accounts else { return Err(ProgramError::NotEnoughAccountKeys); };
    if args.len() != SIGNATURE_BYTES { return Err(ProgramError::InvalidInstructionData); }
    let value = load(proposal)?;
    authorize(governor, profile, UpgradeAction::Cancel, &value.target, &value.buffer, value.hash, args)?;
    super::credential::close(proposal, governor)?;
    sol_log_data(&[b"CF_UPGRADE_CANCELLED", value.target.as_ref(), value.buffer.as_ref()]);
    Ok(())
}

/// Accounts: [executor (signer, w), governor (w), proposal (w), authority PDA, program data (w),
/// target program (w), buffer (w), rent sysvar, clock sysvar, system program, loader].
/// Anyone may execute a due proposal. Buffer and proposal rent return to the governor; the
/// executor pays any program-data extension.
pub(super) fn execute(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [executor, governor, proposal, authority_info, program_data, target, buffer, rent, clock, system, loader] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !args.is_empty() { return Err(ProgramError::InvalidInstructionData); }
    if !executor.is_signer || !executor.is_writable { return Err(ProgramError::MissingRequiredSignature); }
    if governor.key != &GOVERNOR || !governor.is_writable { return Err(ProgramError::IllegalOwner); }
    let value = load(proposal)?;
    if Clock::get()?.slot < value.due { return Err(ProgramError::Custom(130)); }
    let (pda, bump) = authority();
    if authority_info.key != &pda || target.key != &value.target || loader.key != &LOADER
        || rent.key != &sysvar::rent::ID || clock.key != &sysvar::clock::ID || system.key != &solana_system_interface::program::ID
        || program_data.key != &Pubkey::find_program_address(&[target.key.as_ref()], &LOADER).0 {
        return Err(ProgramError::InvalidArgument);
    }
    let seeds: &[&[u8]] = &[AUTHORITY_SEED, &[bump]];
    let infos = [program_data.clone(), target.clone(), buffer.clone(), governor.clone(), rent.clone(), clock.clone(),
        authority_info.clone(), executor.clone(), system.clone(), loader.clone()];
    if value.action == UpgradeAction::Upgrade as u8 {
        if buffer.key != &value.buffer || buffer_hash(buffer)? != value.hash { return Err(ProgramError::Custom(131)); }
        // Grow program data first when the new ELF is larger (the loader refuses less than 10 KiB).
        let needed = buffer.data_len() - BUFFER_HEADER + PROGRAM_DATA_HEADER;
        if needed > program_data.data_len() {
            let more = u32::try_from(needed - program_data.data_len()).map_err(|_| invalid())?.max(MIN_EXTEND);
            let mut data = LOADER_EXTEND_CHECKED.to_le_bytes().to_vec();
            data.extend_from_slice(&more.to_le_bytes());
            invoke_signed(&Instruction { program_id: LOADER, data, accounts: vec![
                AccountMeta::new(*program_data.key, false), AccountMeta::new(*target.key, false),
                AccountMeta::new_readonly(pda, true), AccountMeta::new_readonly(*system.key, false),
                AccountMeta::new(*executor.key, true),
            ] }, &infos, &[seeds])?;
        }
        invoke_signed(&Instruction { program_id: LOADER, data: LOADER_UPGRADE.to_le_bytes().to_vec(), accounts: vec![
            AccountMeta::new(*program_data.key, false), AccountMeta::new(*target.key, false),
            AccountMeta::new(*buffer.key, false), AccountMeta::new(*governor.key, false),
            AccountMeta::new_readonly(*rent.key, false), AccountMeta::new_readonly(*clock.key, false),
            AccountMeta::new_readonly(pda, true),
        ] }, &infos, &[seeds])?;
    } else if value.action == UpgradeAction::Finalize as u8 {
        // No new authority: the loader makes the program permanently immutable.
        invoke_signed(&Instruction { program_id: LOADER, data: LOADER_SET_AUTHORITY.to_le_bytes().to_vec(), accounts: vec![
            AccountMeta::new(*program_data.key, false), AccountMeta::new_readonly(pda, true),
        ] }, &infos, &[seeds])?;
    } else {
        return Err(invalid());
    }
    super::credential::close(proposal, governor)?;
    sol_log_data(&[b"CF_UPGRADE_EXECUTED", &[value.action], value.target.as_ref(), value.buffer.as_ref(), &value.hash]);
    Ok(())
}
