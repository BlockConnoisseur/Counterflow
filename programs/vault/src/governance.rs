//! Program governance. Both Counterflow programs name one vault PDA as their upgrade authority.
//! That PDA signs a loader instruction only here, and only for a proposal that:
//! - at least `THRESHOLD` of the compiled governors approved, each with the ML-DSA key of its
//!   own active profile (an Ed25519 signature alone is never enough), and
//! - has waited out a compile-time timelock counted from the approval that met the threshold,
//!   so users can see it and leave first.
//!
//! Any single governor can cancel a pending proposal (a veto); that closes the proposal's buffer and
//! returns its rent to the proposer. Execution is permissionless once due, and it upgrades only to
//! the exact buffer bytes approved. The PDA never closes a program. A proposal lapses
//! `LIFETIME_SLOTS` after it was opened, so old approvals cannot be completed much later.
//!
//! Growing a program: the loader (Agave 4.x) has no extend instruction a program may call, and it
//! refuses an upgrade in the slot of an extension. So `execute` never extends. When the approved
//! ELF needs more room, anyone first sends the loader's own `ExtendProgram` as a top-level
//! instruction, then executes in a later slot.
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
pub const MAX_GOVERNORS: usize = 5;

const fn governor_slot(value: Option<&str>) -> Option<Pubkey> {
    match value { Some(key) => Some(Pubkey::from_str_const(key)), None => None }
}
/// Compile-time governors: `COUNTERFLOW_UPGRADE_GOVERNOR` (the first) and
/// `COUNTERFLOW_UPGRADE_GOVERNOR_2` .. `_5`, base58, filled without gaps.
const SLOTS: [Option<Pubkey>; MAX_GOVERNORS] = [
    match option_env!("COUNTERFLOW_UPGRADE_GOVERNOR") { Some(key) => Some(Pubkey::from_str_const(key)), None => Some(FIXTURE_GOVERNOR) },
    governor_slot(option_env!("COUNTERFLOW_UPGRADE_GOVERNOR_2")),
    governor_slot(option_env!("COUNTERFLOW_UPGRADE_GOVERNOR_3")),
    governor_slot(option_env!("COUNTERFLOW_UPGRADE_GOVERNOR_4")),
    governor_slot(option_env!("COUNTERFLOW_UPGRADE_GOVERNOR_5")),
];
pub const GOVERNOR_COUNT: usize = {
    let mut count = 0;
    while count < MAX_GOVERNORS && SLOTS[count].is_some() { count += 1; }
    let mut rest = count;
    while rest < MAX_GOVERNORS { assert!(SLOTS[rest].is_none(), "upgrade governors must be numbered without gaps"); rest += 1; }
    count
};
pub const GOVERNORS: [Pubkey; MAX_GOVERNORS] = {
    let mut keys = [Pubkey::new_from_array([0; 32]); MAX_GOVERNORS];
    let mut i = 0;
    while i < GOVERNOR_COUNT { if let Some(key) = SLOTS[i] { keys[i] = key; } i += 1; }
    keys
};
/// Approvals needed (`COUNTERFLOW_UPGRADE_THRESHOLD`, default 1 for local tests).
pub const THRESHOLD: usize = match option_env!("COUNTERFLOW_UPGRADE_THRESHOLD") {
    Some(value) => super::recovery::parse_slots(value) as usize,
    None => 1,
};
const _: () = {
    assert!(THRESHOLD >= 1 && THRESHOLD <= GOVERNOR_COUNT, "COUNTERFLOW_UPGRADE_THRESHOLD must be between 1 and the number of governors");
    let mut i = 0;
    while i < GOVERNOR_COUNT {
        let mut j = i + 1;
        while j < GOVERNOR_COUNT { assert!(!same_key(&GOVERNORS[i], &GOVERNORS[j]), "upgrade governors must be distinct"); j += 1; }
        i += 1;
    }
};
/// Compile-time timelock (`COUNTERFLOW_UPGRADE_DELAY_SLOTS`). The 64-slot default is for tests only.
pub const DELAY_SLOTS: u64 = match option_env!("COUNTERFLOW_UPGRADE_DELAY_SLOTS") {
    Some(value) => super::recovery::parse_slots(value),
    None => 64,
};
/// A proposal can gather approvals and be executed only this long after it was opened:
/// three timelocks plus about a day. After that it can only be cancelled.
pub const LIFETIME_SLOTS: u64 = DELAY_SLOTS.saturating_mul(3).saturating_add(216_000);
/// About two days at 400 ms slots: long enough for users to notice a proposal and withdraw.
#[cfg_attr(not(feature = "production"), allow(dead_code))]
pub const MIN_PRODUCTION_DELAY_SLOTS: u64 = 432_000;
/// A production release needs at least two independent approvals.
#[cfg_attr(not(feature = "production"), allow(dead_code))]
pub const MIN_PRODUCTION_THRESHOLD: usize = 2;
#[cfg(feature = "production")]
const _: () = {
    assert!(option_env!("COUNTERFLOW_UPGRADE_GOVERNOR").is_some() && !same_key(&GOVERNORS[0], &FIXTURE_GOVERNOR),
        "production builds require COUNTERFLOW_UPGRADE_GOVERNOR");
    assert!(THRESHOLD >= MIN_PRODUCTION_THRESHOLD, "production builds require COUNTERFLOW_UPGRADE_THRESHOLD >= 2 (multisig governance)");
    let mut i = 0;
    while i < GOVERNOR_COUNT {
        assert!(!same_key(&GOVERNORS[i], &FIXTURE_GOVERNOR), "production builds must not use the fixture upgrade governor");
        assert!(!same_key(&GOVERNORS[i], &super::market_rewards::PUBLISHER) && !same_key(&GOVERNORS[i], &super::market_rewards::TREASURY),
            "the upgrade governor must differ from the reward publisher and the protocol treasury");
        i += 1;
    }
    assert!(DELAY_SLOTS >= MIN_PRODUCTION_DELAY_SLOTS, "production builds require COUNTERFLOW_UPGRADE_DELAY_SLOTS >= 432000 (~2 days)");
};
const fn same_key(a: &Pubkey, b: &Pubkey) -> bool {
    let (a, b) = (a.as_array(), b.as_array());
    let mut i = 0;
    while i < 32 { if a[i] != b[i] { return false; } i += 1; }
    true
}

fn governor_index(key: &Pubkey) -> Option<usize> { GOVERNORS[..GOVERNOR_COUNT].iter().position(|g| g == key) }

const PROPOSAL_DOMAIN: &[u8; 8] = b"CFUPG002";
/// domain || action || target || buffer || buffer hash || due slot || proposer index ||
/// approval bits || opened slot. The due slot stays `NOT_DUE` until the threshold is met.
const PROPOSAL_LEN: usize = 8 + 1 + 3 * 32 + 8 + 1 + 1 + 8;
const NOT_DUE: u64 = u64::MAX;
/// Custom errors: 130 timelock running, 131 buffer changed, 132 already approved,
/// 133 below threshold, 134 program data too small (extend first), 135 proposal lapsed.
const ALREADY_APPROVED: u32 = 132;
const BELOW_THRESHOLD: u32 = 133;
const EXTEND_FIRST: u32 = 134;
const LAPSED: u32 = 135;
/// Loader v3 instruction indices (bincode u32) and the buffer header (state 1, Some(authority)).
const LOADER_UPGRADE: u32 = 3;
const LOADER_SET_AUTHORITY: u32 = 4;
/// Used only on a cancelled proposal's buffer, with three accounts; closing a program needs four.
const LOADER_CLOSE: u32 = 5;
const BUFFER_HEADER: usize = 37;
const PROGRAM_DATA_HEADER: usize = 45;

const _: () = assert!(LIFETIME_SLOTS > DELAY_SLOTS, "a proposal must outlive its own timelock");
/// True once a proposal is older than its lifetime.
fn lapsed(opened: u64, now: u64) -> bool { now > opened.saturating_add(LIFETIME_SLOTS) }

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

/// Verifies one compiled governor's ML-DSA proof for one action, consumes its profile nonce
/// and returns the governor's index.
fn authorize(
    governor: &AccountInfo<'_>, profile: &AccountInfo<'_>, action: UpgradeAction,
    target: &Pubkey, buffer: &Pubkey, buffer_hash: [u8; 32], proof: &[u8],
) -> Result<usize, ProgramError> {
    let index = governor_index(governor.key).ok_or(ProgramError::IllegalOwner)?;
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
    Ok(index)
}

/// The timelock starts when the approval count first reaches the threshold.
fn due_after(approvals: u8) -> Result<u64, ProgramError> {
    if (approvals.count_ones() as usize) < THRESHOLD { return Ok(NOT_DUE); }
    Clock::get()?.slot.checked_add(DELAY_SLOTS).ok_or(invalid())
}

/// Accounts: [governor (signer, w), governor profile (w), target program, buffer, proposal (w), system].
/// Args: action (1 upgrade, 3 finalize) || ML-DSA proof. A finalize names the target as its buffer.
/// The proposal counts as the proposer's approval.
pub(super) fn propose(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [governor, profile, target, buffer, proposal, system] = accounts else { return Err(ProgramError::NotEnoughAccountKeys); };
    if args.len() != 1 + SIGNATURE_BYTES { return Err(ProgramError::InvalidInstructionData); }
    if target.key != &VAULT_ID && target.key != &HOOK_ID { return Err(ProgramError::IncorrectProgramId); }
    let (action, hash) = match args[0] {
        1 => (UpgradeAction::Upgrade, buffer_hash(buffer)?),
        3 if buffer.key == target.key => (UpgradeAction::Finalize, [0; 32]),
        _ => return Err(ProgramError::InvalidInstructionData),
    };
    let index = authorize(governor, profile, action, target.key, buffer.key, hash, &args[1..])?;
    let (expected, bump) = proposal_address(target.key, buffer.key);
    if proposal.key != &expected { return Err(ProgramError::InvalidSeeds); }
    create_pda(governor, proposal, system, &VAULT_ID, PROPOSAL_LEN,
        &[PROPOSAL_SEED, target.key.as_ref(), buffer.key.as_ref(), &[bump]])?;
    let approvals = 1u8 << index;
    let due = due_after(approvals)?;
    let opened = Clock::get()?.slot;
    let mut data = proposal.try_borrow_mut_data()?;
    data[..8].copy_from_slice(PROPOSAL_DOMAIN);
    data[8] = action as u8;
    data[9..41].copy_from_slice(target.key.as_ref());
    data[41..73].copy_from_slice(buffer.key.as_ref());
    data[73..105].copy_from_slice(&hash);
    data[105..113].copy_from_slice(&due.to_le_bytes());
    data[113] = index as u8;
    data[114] = approvals;
    data[115..123].copy_from_slice(&opened.to_le_bytes());
    sol_log_data(&[b"CF_UPGRADE_PROPOSED", &[action as u8], target.key.as_ref(), buffer.key.as_ref(), &hash, &due.to_le_bytes()]);
    sol_log_data(&[b"CF_UPGRADE_APPROVED", target.key.as_ref(), buffer.key.as_ref(), governor.key.as_ref(), &[approvals], &due.to_le_bytes()]);
    Ok(())
}

struct Proposal { action: u8, target: Pubkey, buffer: Pubkey, hash: [u8; 32], due: u64, proposer: usize, approvals: u8, opened: u64 }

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
        proposer: data[113] as usize,
        approvals: data[114],
        opened: super::read_u64(&data[115..123])?,
    };
    let known = ((1u16 << GOVERNOR_COUNT) - 1) as u8;
    if value.proposer >= GOVERNOR_COUNT || value.approvals & !known != 0 || value.approvals & (1 << value.proposer) == 0 {
        return Err(invalid());
    }
    if proposal_address(&value.target, &value.buffer).0 != *proposal.key { return Err(ProgramError::InvalidSeeds); }
    Ok(value)
}

fn proposal_action(action: u8) -> Result<UpgradeAction, ProgramError> {
    match action { 1 => Ok(UpgradeAction::Upgrade), 3 => Ok(UpgradeAction::Finalize), _ => Err(invalid()) }
}

/// Another governor signs the same intent (action, target, buffer and buffer hash) the proposer did.
/// Accounts: [governor (signer, w), governor profile (w), proposal (w), buffer]. Args: ML-DSA proof.
/// An upgrade approval re-reads the buffer, so nobody approves bytes other than those proposed.
pub(super) fn approve(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [governor, profile, proposal, buffer] = accounts else { return Err(ProgramError::NotEnoughAccountKeys); };
    if args.len() != SIGNATURE_BYTES { return Err(ProgramError::InvalidInstructionData); }
    let value = load(proposal)?;
    if lapsed(value.opened, Clock::get()?.slot) { return Err(ProgramError::Custom(LAPSED)); }
    let action = proposal_action(value.action)?;
    if buffer.key != &value.buffer { return Err(ProgramError::InvalidArgument); }
    if action == UpgradeAction::Upgrade && buffer_hash(buffer)? != value.hash { return Err(ProgramError::Custom(131)); }
    let index = authorize(governor, profile, action, &value.target, &value.buffer, value.hash, args)?;
    if value.approvals & (1 << index) != 0 { return Err(ProgramError::Custom(ALREADY_APPROVED)); }
    let approvals = value.approvals | (1 << index);
    let due = if value.due == NOT_DUE { due_after(approvals)? } else { value.due };
    let mut data = proposal.try_borrow_mut_data()?;
    data[105..113].copy_from_slice(&due.to_le_bytes());
    data[114] = approvals;
    sol_log_data(&[b"CF_UPGRADE_APPROVED", value.target.as_ref(), value.buffer.as_ref(), governor.key.as_ref(), &[approvals], &due.to_le_bytes()]);
    Ok(())
}

/// Any one governor may cancel (veto) a pending proposal; the proposal rent goes to that governor.
/// Accounts: [governor (signer, w), governor profile (w), proposal (w)], and for an upgrade proposal
/// also [proposer (w), buffer (w), authority PDA, loader]. Args: ML-DSA proof.
/// Cancelling an upgrade closes its buffer, which only the governance PDA can do, and returns the
/// buffer rent to the governor that opened the proposal.
pub(super) fn cancel(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [governor, profile, proposal, rest @ ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys); };
    if args.len() != SIGNATURE_BYTES { return Err(ProgramError::InvalidInstructionData); }
    let value = load(proposal)?;
    authorize(governor, profile, UpgradeAction::Cancel, &value.target, &value.buffer, value.hash, args)?;
    if value.action == UpgradeAction::Upgrade as u8 {
        let [proposer, buffer, authority_info, loader] = rest else { return Err(ProgramError::NotEnoughAccountKeys); };
        let (pda, bump) = authority();
        if proposer.key != &GOVERNORS[value.proposer] || buffer.key != &value.buffer || authority_info.key != &pda || loader.key != &LOADER {
            return Err(ProgramError::InvalidArgument);
        }
        // Still a loader buffer under the governance PDA: this can never name a program or its data.
        buffer_hash(buffer)?;
        invoke_signed(&Instruction { program_id: LOADER, data: LOADER_CLOSE.to_le_bytes().to_vec(), accounts: vec![
            AccountMeta::new(*buffer.key, false), AccountMeta::new(*proposer.key, false), AccountMeta::new_readonly(pda, true),
        ] }, &[buffer.clone(), proposer.clone(), authority_info.clone(), loader.clone()], &[&[AUTHORITY_SEED, &[bump]]])?;
    } else if !rest.is_empty() {
        return Err(ProgramError::InvalidArgument);
    }
    super::credential::close(proposal, governor)?;
    sol_log_data(&[b"CF_UPGRADE_CANCELLED", value.target.as_ref(), value.buffer.as_ref()]);
    Ok(())
}

/// Accounts: [executor (signer, w), governor (w), proposal (w), authority PDA, program data (w),
/// target program (w), buffer (w), rent sysvar, clock sysvar, system program, loader].
/// Anyone may execute a due proposal. `governor` is the proposer, who receives the buffer and
/// proposal rent. The program data must already be large enough for the approved ELF (error 134
/// otherwise): extend it with the loader's top-level `ExtendProgram` in an earlier slot.
pub(super) fn execute(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [executor, governor, proposal, authority_info, program_data, target, buffer, rent, clock, system, loader] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !args.is_empty() { return Err(ProgramError::InvalidInstructionData); }
    if !executor.is_signer || !executor.is_writable { return Err(ProgramError::MissingRequiredSignature); }
    let value = load(proposal)?;
    if governor.key != &GOVERNORS[value.proposer] || !governor.is_writable { return Err(ProgramError::IllegalOwner); }
    if (value.approvals.count_ones() as usize) < THRESHOLD || value.due == NOT_DUE { return Err(ProgramError::Custom(BELOW_THRESHOLD)); }
    let now = Clock::get()?.slot;
    if now < value.due { return Err(ProgramError::Custom(130)); }
    if lapsed(value.opened, now) { return Err(ProgramError::Custom(LAPSED)); }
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
        // The loader cannot be asked to extend from here, and it refuses to upgrade in the slot
        // of an extension, so a larger ELF needs a separate top-level ExtendProgram first.
        let needed = buffer.data_len() - BUFFER_HEADER + PROGRAM_DATA_HEADER;
        if needed > program_data.data_len() {
            solana_program::msg!("program data too small: extend by {} bytes, then execute in a later slot", needed - program_data.data_len());
            return Err(ProgramError::Custom(EXTEND_FIRST));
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proposals_lapse_after_their_lifetime() {
        assert!(!lapsed(100, 100));
        assert!(!lapsed(100, 100 + LIFETIME_SLOTS));
        assert!(lapsed(100, 101 + LIFETIME_SLOTS));
        assert!(!lapsed(u64::MAX - 1, u64::MAX), "no overflow near the end of the slot range");
    }

    #[test]
    fn compiled_governors_are_found_by_key_only() {
        assert_eq!(governor_index(&GOVERNORS[0]), Some(0));
        assert_eq!(governor_index(&Pubkey::new_from_array([0; 32])), None, "an unused slot is not a governor");
        assert_eq!(governor_index(&Pubkey::new_from_array([9; 32])), None);
    }
}
