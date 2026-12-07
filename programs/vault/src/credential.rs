//! Voluntary replacement of the independent key. Staging has no custody authority.

use super::{
    ACTIVE_PROFILE_LEN, EPOCH_RANGE, KEY_END, KEY_START, MAX_INTENT_WINDOW_SLOTS,
    PREPARED_ROW_BYTES, PREPARED_ROWS, check_active_profile, check_profile, check_profile_identity,
    prepare_profile_row, profile_epoch, proof_error, read_u64,
};
use counterflow_authorization::{
    AuthorizationError, KEY_BYTES, RotationIntent, SIGNATURE_BYTES, verify_enrollment_prepared,
};
use counterflow_runtime_common::{CANDIDATE_SEED, VAULT_ID, create_pda};
use solana_program::{
    account_info::AccountInfo, clock::Clock, entrypoint::ProgramResult, hash::hash,
    log::sol_log_data, program_error::ProgramError, pubkey::Pubkey, sysvar::Sysvar,
};

const DOMAIN: &[u8; 8] = b"CFKEY001";
const ROWS: usize = 84;
const PROVEN: usize = 85;
pub(super) const REGISTERED_BACKUP: u8 = 2;
// This is an artifact lifetime, not a delay or a security recovery policy.
// A recovery candidate must outlive the recovery delay plus its request window.
const MAX_CANDIDATE_SLOTS: u64 = if super::recovery::DELAY_SLOTS + 1_024 > 4_096 { super::recovery::DELAY_SLOTS + 1_024 } else { 4_096 };

pub(super) struct Candidate {
    pub(super) digest: [u8; 32],
    epoch: [u8; 4],
    pub(super) expiry: [u8; 8],
}

impl Candidate {
    fn seeds<'a>(&'a self, profile: &'a Pubkey) -> [&'a [u8]; 5] {
        [
            CANDIDATE_SEED,
            profile.as_ref(),
            &self.digest,
            &self.epoch,
            &self.expiry,
        ]
    }

    pub(super) fn load(
        account: &AccountInfo<'_>,
        profile: &Pubkey,
        state: &[u8],
    ) -> Result<Self, ProgramError> {
        if account.owner != &VAULT_ID
            || state.len() < KEY_END
            || &state[..8] != DOMAIN
            || &state[8..40] != profile.as_ref()
        {
            return Err(ProgramError::InvalidAccountData);
        }
        let candidate = Self {
            digest: state[40..72].try_into().unwrap(),
            epoch: state[72..76].try_into().unwrap(),
            expiry: state[76..84].try_into().unwrap(),
        };
        if Pubkey::find_program_address(&candidate.seeds(profile), &VAULT_ID).0 != *account.key {
            return Err(ProgramError::InvalidSeeds);
        }
        Ok(candidate)
    }

    pub(super) fn require_current(&self, profile: &[u8], slot: u64) -> ProgramResult {
        if self.epoch != profile_epoch(profile).to_le_bytes() {
            return Err(proof_error(AuthorizationError::UnexpectedContext));
        }
        if u64::from_le_bytes(self.expiry) <= slot {
            return Err(proof_error(AuthorizationError::Expired));
        }
        Ok(())
    }
}

pub(super) fn open(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [owner, profile, candidate, system] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if args.len() != 8 + KEY_BYTES {
        return Err(ProgramError::InvalidInstructionData);
    }
    check_profile_identity(owner, profile)?;
    let state = profile.try_borrow_data()?;
    check_active_profile(&state, &owner.key.to_bytes())?;
    let (expiry, key) = args.split_at(8);
    let now = Clock::get()?.slot;
    let expires = read_u64(expiry)?;
    if expires <= now || expires.saturating_sub(now) > MAX_CANDIDATE_SLOTS {
        return Err(proof_error(AuthorizationError::Expired));
    }
    if key == &state[KEY_START..KEY_END] {
        return Err(ProgramError::InvalidInstructionData);
    }
    let fields = Candidate {
        digest: hash(key).to_bytes(),
        epoch: profile_epoch(&state).to_le_bytes(),
        expiry: expires.to_le_bytes(),
    };
    let [domain, address, digest, epoch, expiry] = fields.seeds(profile.key);
    let (expected, bump) =
        Pubkey::find_program_address(&[domain, address, digest, epoch, expiry], &VAULT_ID);
    if expected != *candidate.key {
        return Err(ProgramError::InvalidSeeds);
    }
    create_pda(
        owner,
        candidate,
        system,
        &VAULT_ID,
        KEY_END,
        &[domain, address, digest, epoch, expiry, &[bump]],
    )?;
    let mut candidate_data = candidate.try_borrow_mut_data()?;
    candidate_data[..8].copy_from_slice(DOMAIN);
    candidate_data[8..40].copy_from_slice(address);
    candidate_data[40..72].copy_from_slice(digest);
    candidate_data[72..76].copy_from_slice(epoch);
    candidate_data[76..84].copy_from_slice(expiry);
    candidate_data[84..KEY_START].fill(0);
    candidate_data[KEY_START..KEY_END].copy_from_slice(key);
    Ok(())
}

pub(super) fn prepare(accounts: &[AccountInfo<'_>]) -> ProgramResult {
    let [owner, profile, candidate, system] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    check_profile_identity(owner, profile)?;
    let active = profile.try_borrow_data()?;
    check_active_profile(&active, &owner.key.to_bytes())?;
    let (row, start) = {
        let state = candidate.try_borrow_data()?;
        Candidate::load(candidate, profile.key, &state)?
            .require_current(&active, Clock::get()?.slot)?;
        let row = usize::from(state[ROWS]);
        let start = KEY_END + row * PREPARED_ROW_BYTES;
        if row >= PREPARED_ROWS || start != state.len() || state[PROVEN] != 0 {
            return Err(ProgramError::InvalidAccountData);
        }
        (row, start)
    };
    prepare_profile_row(&VAULT_ID, owner, candidate, system, row, start)?;
    candidate.try_borrow_mut_data()?[ROWS] += 1;
    Ok(())
}

#[inline(never)]
pub(super) fn prove(accounts: &[AccountInfo<'_>], proof: &[u8]) -> ProgramResult {
    let [owner, profile, candidate] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if proof.len() != SIGNATURE_BYTES {
        return Err(ProgramError::InvalidInstructionData);
    }
    check_profile_identity(owner, profile)?;
    let active = profile.try_borrow_data()?;
    check_active_profile(&active, &owner.key.to_bytes())?;
    let mut state = candidate.try_borrow_mut_data()?;
    Candidate::load(candidate, profile.key, &state)?
        .require_current(&active, Clock::get()?.slot)?;
    if state.len() != ACTIVE_PROFILE_LEN
        || usize::from(state[ROWS]) != PREPARED_ROWS
        || state[PROVEN] != 0
    {
        return Err(ProgramError::InvalidAccountData);
    }
    verify_enrollment_prepared(
        active[40..72].try_into().unwrap(),
        &VAULT_ID.to_bytes(),
        &owner.key.to_bytes(),
        &candidate.key.to_bytes(),
        state[KEY_START..KEY_END].try_into().unwrap(),
        &state[KEY_END..],
        proof,
    )
    .map_err(proof_error)?;
    state[PROVEN] = 1;
    Ok(())
}

#[inline(never)]
pub(super) fn rotate(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [owner, profile, candidate, policy @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if args.len() != 16 + SIGNATURE_BYTES {
        return Err(ProgramError::InvalidInstructionData);
    }
    check_profile(owner, profile)?;
    let now = Clock::get()?.slot;
    let nonce = read_u64(&args[..8])?;
    let expiry_slot = read_u64(&args[8..16])?;
    let mut active = profile.try_borrow_mut_data()?;
    check_active_profile(&active, &owner.key.to_bytes())?;
    let staged = candidate.try_borrow_data()?;
    let fields = Candidate::proven(candidate, profile.key, &staged, &active, now)?;
    super::recovery::check_rotation_backup(profile.key, &active, policy, &fields.digest)?;
    if expiry_slot <= now
        || expiry_slot > u64::from_le_bytes(fields.expiry)
        || expiry_slot.saturating_sub(now) > MAX_INTENT_WINDOW_SLOTS
    {
        return Err(proof_error(AuthorizationError::Expired));
    }
    if nonce != read_u64(&active[72..80])? {
        return Err(proof_error(AuthorizationError::UnexpectedContext));
    }
    let epoch = profile_epoch(&active);
    RotationIntent {
        deployment: active[40..72].try_into().unwrap(),
        program: VAULT_ID.to_bytes(),
        owner: owner.key.to_bytes(),
        profile: profile.key.to_bytes(),
        candidate: candidate.key.to_bytes(),
        epoch: u64::from(epoch),
        nonce,
        expiry_slot,
    }
    .verify(&active[KEY_END..], &args[16..])
    .map_err(proof_error)?;
    let next_epoch = install(&mut active, &staged)?;
    drop(staged);
    close(candidate, owner)?;
    sol_log_data(&[
        b"CF_KEY_ROTATED_1",
        profile.key.as_ref(),
        &next_epoch.to_le_bytes(),
        &fields.digest,
    ]);
    Ok(())
}

pub(super) fn close_expired(accounts: &[AccountInfo<'_>]) -> ProgramResult {
    let [owner, profile, candidate] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    check_profile_identity(owner, profile)?;
    let active = profile.try_borrow_data()?;
    check_active_profile(&active, &owner.key.to_bytes())?;
    let state = candidate.try_borrow_data()?;
    let fields = Candidate::load(candidate, profile.key, &state)?;
    if state[PROVEN] == REGISTERED_BACKUP {
        return Err(ProgramError::InvalidArgument);
    }
    if fields.epoch == profile_epoch(&active).to_le_bytes()
        && u64::from_le_bytes(fields.expiry) > Clock::get()?.slot
    {
        return Err(ProgramError::InvalidArgument);
    }
    drop(state);
    close(candidate, owner)
}

pub(super) fn close(candidate: &AccountInfo<'_>, owner: &AccountInfo<'_>) -> ProgramResult {
    if !candidate.is_writable || candidate.key == owner.key {
        return Err(ProgramError::InvalidArgument);
    }
    let refund = owner
        .lamports()
        .checked_add(candidate.lamports())
        .ok_or(ProgramError::ArithmeticOverflow)?;
    candidate.resize(0)?;
    **candidate.try_borrow_mut_lamports()? = 0;
    **owner.try_borrow_mut_lamports()? = refund;
    candidate.assign(&solana_system_interface::program::ID);
    Ok(())
}

impl Candidate {
    pub(super) fn proven(
        account: &AccountInfo<'_>,
        profile: &Pubkey,
        state: &[u8],
        active: &[u8],
        now: u64,
    ) -> Result<Self, ProgramError> {
        let candidate = Self::load(account, profile, state)?;
        candidate.require_current(active, now)?;
        require_prepared(state, 1)?;
        Ok(candidate)
    }

    pub(super) fn backup(
        account: &AccountInfo<'_>,
        profile: &Pubkey,
        state: &[u8],
    ) -> Result<Self, ProgramError> {
        let candidate = Self::load(account, profile, state)?;
        require_prepared(state, REGISTERED_BACKUP)?;
        Ok(candidate)
    }
}

fn require_prepared(state: &[u8], status: u8) -> ProgramResult {
    if state.len() != ACTIVE_PROFILE_LEN
        || usize::from(state[ROWS]) != PREPARED_ROWS
        || state[PROVEN] != status
    {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(())
}

pub(super) fn register_backup(state: &mut [u8]) {
    state[PROVEN] = REGISTERED_BACKUP;
}

pub(super) fn install(active: &mut [u8], staged: &[u8]) -> Result<u32, ProgramError> {
    let epoch = profile_epoch(active)
        .checked_add(1)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    let nonce = read_u64(&active[72..80])?
        .checked_add(1)
        .ok_or(proof_error(AuthorizationError::NonceExhausted))?;
    active[KEY_START..].copy_from_slice(&staged[KEY_START..]);
    active[EPOCH_RANGE].copy_from_slice(&epoch.to_le_bytes());
    active[72..80].copy_from_slice(&nonce.to_le_bytes());
    Ok(epoch)
}
