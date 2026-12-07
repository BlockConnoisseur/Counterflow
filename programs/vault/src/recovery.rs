//! Optional same-wallet recovery for the local fixture.

use super::{
    KEY_END, MAX_INTENT_WINDOW_SLOTS, RECOVERY_ENABLED_OFFSET, check_active_profile, check_profile,
    check_profile_identity, credential, profile_epoch, proof_error, read_u64,
};
use counterflow_authorization::{
    AuthorizationError, RecoveryAction, RecoveryIntent, SIGNATURE_BYTES,
};
use counterflow_runtime_common::{PROFILE_SEED, RECOVERY_SEED, VAULT_ID, create_pda};
use solana_program::{
    account_info::AccountInfo, clock::Clock, entrypoint::ProgramResult, log::sol_log_data,
    program_error::ProgramError, pubkey::Pubkey, sysvar::Sysvar,
};

const DOMAIN: &[u8; 8] = b"CFRECO01";
const SIZE: usize = 176;
/// Slots between a backup-key recovery request and its earliest completion, during which the
/// active key can veto. Compile-time (`COUNTERFLOW_RECOVERY_DELAY_SLOTS`); the 64-slot default is
/// a test fixture. Production builds require at least ~1 day.
pub(super) const DELAY_SLOTS: u64 = match option_env!("COUNTERFLOW_RECOVERY_DELAY_SLOTS") {
    Some(value) => parse_slots(value),
    None => 64,
};
#[cfg_attr(not(feature = "production"), allow(dead_code))]
pub(super) const MIN_PRODUCTION_DELAY_SLOTS: u64 = 216_000;
#[cfg(feature = "production")]
const _: () = assert!(DELAY_SLOTS >= MIN_PRODUCTION_DELAY_SLOTS, "production builds require COUNTERFLOW_RECOVERY_DELAY_SLOTS >= 216000 (~1 day)");
/// A request must leave room to finish after the delay.
const MAX_REQUEST_SLOTS: u64 = DELAY_SLOTS + 512;
pub(super) const fn parse_slots(value: &str) -> u64 {
    let bytes = value.as_bytes();
    assert!(!bytes.is_empty() && bytes.len() <= 12, "invalid slot count");
    let (mut i, mut total) = (0, 0u64);
    while i < bytes.len() {
        assert!(bytes[i].is_ascii_digit(), "invalid slot count");
        total = total * 10 + (bytes[i] - b'0') as u64;
        i += 1;
    }
    assert!(total > 0, "invalid slot count");
    total
}
const REQUEST_PENDING: u32 = 201;
const WAITING_FOR_DELAY: u32 = 202;

#[derive(Clone, Copy)]
struct Pending {
    candidate: Pubkey,
    eligible: u64,
    expires: u64,
    epoch: u32,
}

impl Pending {
    fn current(self, epoch: u32, now: u64) -> bool {
        self.epoch == epoch && now < self.expires
    }
}

#[derive(Default)]
struct Policy {
    backup: Pubkey,
    digest: [u8; 32],
    revision: u64,
    sequence: u64,
    pending: Option<Pending>,
}

fn address(profile: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[RECOVERY_SEED, profile.as_ref()], &VAULT_ID)
}

impl Policy {
    fn load(account: &AccountInfo<'_>, profile: &Pubkey) -> Result<Self, ProgramError> {
        if account.owner != &VAULT_ID || address(profile).0 != *account.key {
            return Err(ProgramError::InvalidSeeds);
        }
        let data = account.try_borrow_data()?;
        if data.len() != SIZE || &data[..8] != DOMAIN || &data[8..40] != profile.as_ref() {
            return Err(ProgramError::InvalidAccountData);
        }
        let candidate = Pubkey::new_from_array(data[120..152].try_into().unwrap());
        let pending = if candidate == Pubkey::default() {
            None
        } else {
            Some(Pending {
                candidate,
                eligible: read_u64(&data[152..160])?,
                expires: read_u64(&data[160..168])?,
                epoch: u32::from_le_bytes(data[168..172].try_into().unwrap()),
            })
        };
        Ok(Self {
            backup: Pubkey::new_from_array(data[40..72].try_into().unwrap()),
            digest: data[72..104].try_into().unwrap(),
            revision: read_u64(&data[104..112])?,
            sequence: read_u64(&data[112..120])?,
            pending,
        })
    }

    fn store(&self, account: &AccountInfo<'_>, profile: &Pubkey) -> ProgramResult {
        if !account.is_writable {
            return Err(ProgramError::InvalidArgument);
        }
        let mut data = account.try_borrow_mut_data()?;
        data[..8].copy_from_slice(DOMAIN);
        data[8..40].copy_from_slice(profile.as_ref());
        data[40..72].copy_from_slice(self.backup.as_ref());
        data[72..104].copy_from_slice(&self.digest);
        data[104..112].copy_from_slice(&self.revision.to_le_bytes());
        data[112..120].copy_from_slice(&self.sequence.to_le_bytes());
        data[120..].fill(0);
        if let Some(pending) = self.pending {
            data[120..152].copy_from_slice(pending.candidate.as_ref());
            data[152..160].copy_from_slice(&pending.eligible.to_le_bytes());
            data[160..168].copy_from_slice(&pending.expires.to_le_bytes());
            data[168..172].copy_from_slice(&pending.epoch.to_le_bytes());
        }
        Ok(())
    }

    fn pending(&self, active: &[u8], now: u64) -> Result<Pending, ProgramError> {
        let pending = self.pending.ok_or(ProgramError::InvalidAccountData)?;
        if !pending.current(profile_epoch(active), now) {
            return Err(proof_error(AuthorizationError::Expired));
        }
        Ok(pending)
    }

    fn verify_backup(
        &self,
        backup: &AccountInfo<'_>,
        profile: &Pubkey,
        intent: &RecoveryIntent,
        proof: &[u8],
    ) -> ProgramResult {
        let data = backup.try_borrow_data()?;
        self.check_backup(backup, profile, &data)?;
        intent.verify(&data[KEY_END..], proof).map_err(proof_error)
    }

    fn check_backup(
        &self,
        backup: &AccountInfo<'_>,
        profile: &Pubkey,
        data: &[u8],
    ) -> ProgramResult {
        if self.backup != *backup.key
            || credential::Candidate::backup(backup, profile, data)?.digest != self.digest
        {
            return Err(ProgramError::InvalidSeeds);
        }
        Ok(())
    }
}

pub(super) fn check_rotation_backup(
    profile: &Pubkey,
    active: &[u8],
    policy_accounts: &[AccountInfo<'_>],
    candidate: &[u8; 32],
) -> ProgramResult {
    match (active[RECOVERY_ENABLED_OFFSET], policy_accounts) {
        (0, []) => Ok(()),
        (1, [policy]) => different_key(candidate, &Policy::load(policy, profile)?.digest),
        _ => Err(ProgramError::InvalidAccountData),
    }
}

fn different_key(candidate: &[u8; 32], backup: &[u8; 32]) -> ProgramResult {
    if candidate == backup {
        return Err(ProgramError::InvalidArgument);
    }
    Ok(())
}

fn expiry(args: &[u8], extra: usize, now: u64) -> Result<u64, ProgramError> {
    if args.len() != 8 + extra + SIGNATURE_BYTES {
        return Err(ProgramError::InvalidInstructionData);
    }
    let expiry = read_u64(&args[..8])?;
    if expiry <= now || expiry.saturating_sub(now) > MAX_INTENT_WINDOW_SLOTS {
        return Err(proof_error(AuthorizationError::Expired));
    }
    Ok(expiry)
}

fn read_owner(profile: &AccountInfo<'_>, active: &[u8]) -> Result<Pubkey, ProgramError> {
    let owner = Pubkey::new_from_array(
        active
            .get(8..40)
            .ok_or(ProgramError::InvalidAccountData)?
            .try_into()
            .unwrap(),
    );
    if profile.owner != &VAULT_ID
        || Pubkey::find_program_address(&[PROFILE_SEED, owner.as_ref()], &VAULT_ID).0
            != *profile.key
        || active.get(RECOVERY_ENABLED_OFFSET) != Some(&1)
    {
        return Err(ProgramError::InvalidAccountData);
    }
    check_active_profile(active, &owner.to_bytes())?;
    Ok(owner)
}

struct IntentContext<'a> {
    active: &'a [u8],
    owner: &'a Pubkey,
    profile: &'a Pubkey,
    policy: &'a Pubkey,
    state: &'a Policy,
}

impl IntentContext<'_> {
    fn intent(
        &self,
        action: RecoveryAction,
        approval_expiry: u64,
        sequence: u64,
        pending: Pending,
    ) -> RecoveryIntent {
        RecoveryIntent {
            action,
            deployment: self.active[40..72].try_into().unwrap(),
            program: VAULT_ID.to_bytes(),
            owner: self.owner.to_bytes(),
            profile: self.profile.to_bytes(),
            policy: self.policy.to_bytes(),
            backup: self.state.backup.to_bytes(),
            candidate: pending.candidate.to_bytes(),
            epoch: u64::from(pending.epoch),
            revision: self.state.revision,
            sequence,
            approval_expiry,
            request_expiry: pending.expires,
            eligible_at: pending.eligible,
        }
    }
}

#[inline(never)]
pub(super) fn configure(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [owner, profile, policy, candidate, system, previous @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    check_profile(owner, profile)?;
    if !policy.is_writable || !candidate.is_writable {
        return Err(ProgramError::InvalidArgument);
    }
    let now = Clock::get()?.slot;
    let approval_expiry = expiry(args, 0, now)?;
    let mut active = profile.try_borrow_mut_data()?;
    check_active_profile(&active, &owner.key.to_bytes())?;
    let (expected, bump) = address(profile.key);
    if expected != *policy.key {
        return Err(ProgramError::InvalidSeeds);
    }
    let mut state = match (active[RECOVERY_ENABLED_OFFSET], previous) {
        (0, []) => Policy::default(),
        (1, [old]) => {
            let state = Policy::load(policy, profile.key)?;
            state.check_backup(old, profile.key, &old.try_borrow_data()?)?;
            state
        }
        _ => return Err(ProgramError::InvalidAccountData),
    };
    let mut staged = candidate.try_borrow_mut_data()?;
    let fields = credential::Candidate::proven(candidate, profile.key, &staged, &active, now)?;
    different_key(&fields.digest, &state.digest)?;
    if approval_expiry > u64::from_le_bytes(fields.expiry) {
        return Err(proof_error(AuthorizationError::Expired));
    }
    let context = IntentContext {
        active: &active,
        owner: owner.key,
        profile: profile.key,
        policy: policy.key,
        state: &state,
    };
    context
        .intent(
            RecoveryAction::Configure,
            approval_expiry,
            state.sequence,
            Pending {
                candidate: *candidate.key,
                eligible: 0,
                expires: 0,
                epoch: profile_epoch(&active),
            },
        )
        .verify(&active[KEY_END..], &args[8..])
        .map_err(proof_error)?;

    if let [old] = previous {
        credential::close(old, owner)?;
    } else {
        create_pda(
            owner,
            policy,
            system,
            &VAULT_ID,
            SIZE,
            &[RECOVERY_SEED, profile.key.as_ref(), &[bump]],
        )?;
    }
    credential::register_backup(&mut staged);
    state.backup = *candidate.key;
    state.digest = fields.digest;
    state.revision = state
        .revision
        .checked_add(1)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    state.pending = None;
    state.store(policy, profile.key)?;
    active[RECOVERY_ENABLED_OFFSET] = 1;
    sol_log_data(&[
        b"CF_RECOVERY_CONFIG_1",
        profile.key.as_ref(),
        &state.revision.to_le_bytes(),
        &fields.digest,
    ]);
    Ok(())
}

#[inline(never)]
pub(super) fn request(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [owner, profile, policy, backup, candidate] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    check_profile_identity(owner, profile)?;
    let now = Clock::get()?.slot;
    let approval_expiry = expiry(args, 8, now)?;
    let active = profile.try_borrow_data()?;
    let owner_key = read_owner(profile, &active)?;
    let epoch = profile_epoch(&active);
    let mut state = Policy::load(policy, profile.key)?;
    if state
        .pending
        .is_some_and(|request| request.current(epoch, now))
    {
        return Err(ProgramError::Custom(REQUEST_PENDING));
    }
    let next_sequence = state
        .sequence
        .checked_add(1)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    let staged = candidate.try_borrow_data()?;
    let fields = credential::Candidate::proven(candidate, profile.key, &staged, &active, now)?;
    different_key(&fields.digest, &state.digest)?;
    let expires = read_u64(&args[8..16])?;
    let eligible = now
        .checked_add(DELAY_SLOTS)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    if expires <= eligible
        || expires.saturating_sub(now) > MAX_REQUEST_SLOTS
        || expires > u64::from_le_bytes(fields.expiry)
        || approval_expiry > expires
    {
        return Err(proof_error(AuthorizationError::Expired));
    }
    let context = IntentContext {
        active: &active,
        owner: &owner_key,
        profile: profile.key,
        policy: policy.key,
        state: &state,
    };
    let pending = Pending {
        candidate: *candidate.key,
        eligible,
        expires,
        epoch,
    };
    let intent = context.intent(
        RecoveryAction::Request,
        approval_expiry,
        next_sequence,
        Pending {
            eligible: 0,
            ..pending
        },
    );
    state.verify_backup(backup, profile.key, &intent, &args[16..])?;
    state.sequence = next_sequence;
    state.pending = Some(pending);
    state.store(policy, profile.key)?;
    sol_log_data(&[
        b"CF_RECOVERY_REQUEST_1",
        profile.key.as_ref(),
        candidate.key.as_ref(),
        &state.sequence.to_le_bytes(),
        &eligible.to_le_bytes(),
        &expires.to_le_bytes(),
    ]);
    Ok(())
}

#[inline(never)]
pub(super) fn finish(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [owner, profile, policy, backup, candidate] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    check_profile(owner, profile)?;
    let now = Clock::get()?.slot;
    let approval_expiry = expiry(args, 0, now)?;
    let mut active = profile.try_borrow_mut_data()?;
    let owner_key = read_owner(profile, &active)?;
    let mut state = Policy::load(policy, profile.key)?;
    let pending = state.pending(&active, now)?;
    if now < pending.eligible {
        return Err(ProgramError::Custom(WAITING_FOR_DELAY));
    }
    if approval_expiry > pending.expires {
        return Err(proof_error(AuthorizationError::Expired));
    }
    if pending.candidate != *candidate.key {
        return Err(ProgramError::InvalidSeeds);
    }
    let staged = candidate.try_borrow_data()?;
    let fields = credential::Candidate::proven(candidate, profile.key, &staged, &active, now)?;
    different_key(&fields.digest, &state.digest)?;
    let context = IntentContext {
        active: &active,
        owner: &owner_key,
        profile: profile.key,
        policy: policy.key,
        state: &state,
    };
    let intent = context.intent(
        RecoveryAction::Finish,
        approval_expiry,
        state.sequence,
        pending,
    );
    state.verify_backup(backup, profile.key, &intent, &args[8..])?;
    let next_epoch = credential::install(&mut active, &staged)?;
    drop(staged);
    credential::close(candidate, owner)?;
    state.pending = None;
    state.store(policy, profile.key)?;
    sol_log_data(&[
        b"CF_RECOVERY_FINALIZED_1",
        profile.key.as_ref(),
        &state.sequence.to_le_bytes(),
        &next_epoch.to_le_bytes(),
        &fields.digest,
    ]);
    Ok(())
}

#[inline(never)]
pub(super) fn veto(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [profile, policy] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let now = Clock::get()?.slot;
    let approval_expiry = expiry(args, 0, now)?;
    let active = profile.try_borrow_data()?;
    let owner = read_owner(profile, &active)?;
    let mut state = Policy::load(policy, profile.key)?;
    let pending = state.pending(&active, now)?;
    if approval_expiry > pending.expires {
        return Err(proof_error(AuthorizationError::Expired));
    }
    let context = IntentContext {
        active: &active,
        owner: &owner,
        profile: profile.key,
        policy: policy.key,
        state: &state,
    };
    context
        .intent(
            RecoveryAction::Veto,
            approval_expiry,
            state.sequence,
            pending,
        )
        .verify(&active[KEY_END..], &args[8..])
        .map_err(proof_error)?;
    state.pending = None;
    state.store(policy, profile.key)?;
    sol_log_data(&[
        b"CF_RECOVERY_VETOED_1",
        profile.key.as_ref(),
        &state.sequence.to_le_bytes(),
    ]);
    Ok(())
}

pub(super) fn clear(accounts: &[AccountInfo<'_>]) -> ProgramResult {
    let [profile, policy] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let active = profile.try_borrow_data()?;
    read_owner(profile, &active)?;
    let mut state = Policy::load(policy, profile.key)?;
    if state
        .pending
        .ok_or(ProgramError::InvalidAccountData)?
        .current(profile_epoch(&active), Clock::get()?.slot)
    {
        return Err(ProgramError::Custom(REQUEST_PENDING));
    }
    state.pending = None;
    state.store(policy, profile.key)?;
    sol_log_data(&[
        b"CF_RECOVERY_CLEARED_1",
        profile.key.as_ref(),
        &state.sequence.to_le_bytes(),
    ]);
    Ok(())
}
