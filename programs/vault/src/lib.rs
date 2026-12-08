use counterflow_authorization::{
    AuthorizationError, Context, KEY_BYTES, Operation, PREPARED_BYTES, PREPARED_ROW_BYTES,
    PREPARED_ROWS, Profile, SIGNATURE_BYTES, prepare_row, public_key_hash,
    verify_enrollment_prepared, verify_prepared,
};
use counterflow_runtime_common::{
    ACTIVATE, CREATOR_CLAIM, PROTOCOL_CLAIM, UPGRADE_APPROVE, UPGRADE_CANCEL, UPGRADE_EXECUTE, UPGRADE_PROPOSE, CREATOR_ATTEST, CANDIDATE_CLOSE, CANDIDATE_OPEN, CANDIDATE_PREPARE, CANDIDATE_PROVE,
    CANDIDATE_ROTATE, ENROLL, HOOK_ID, MARKET_GRADUATE, MARKET_INIT, MARKET_SWAP, PERMIT_LEN, PERMIT_SEED,
    PREPARE, PROFILE_SEED, Permit, RECOVERY_CLEAR, RECOVERY_CONFIGURE, RECOVERY_FINISH,
    RECOVERY_REQUEST, RECOVERY_VETO, TRANSFER, VAULT_ID, check_system, create_pda, grow_pda,
};
use solana_program::{
    account_info::AccountInfo, clock::Clock, entrypoint::ProgramResult, program::invoke_signed,
    program_error::ProgramError, pubkey::Pubkey, sysvar::Sysvar,
};
use spl_token_2022_interface::{
    extension::{
        BaseStateWithExtensions, ExtensionType, StateWithExtensions, immutable_owner::ImmutableOwner,
        transfer_hook::TransferHook,
    },
    instruction::transfer_checked,
    state::{Account, AccountState, Mint},
};
use spl_transfer_hook_interface::{
    get_extra_account_metas_address, onchain::add_extra_accounts_for_execute_cpi,
};

mod credential;
mod custody;
mod funding;
mod governance;
mod launch;
mod market;
mod market_rewards;
mod pump;
mod recovery;
mod venue;

const PROFILE_DOMAIN: &[u8; 8] = b"CFVLT002";
const KEY_START: usize = 88;
const KEY_END: usize = KEY_START + KEY_BYTES;
const ACTIVE_PROFILE_LEN: usize = KEY_END + PREPARED_BYTES;
const ROWS_OFFSET: usize = 80;
const ACTIVE_OFFSET: usize = 81;
const EPOCH_RANGE: std::ops::Range<usize> = 82..86;
const RECOVERY_ENABLED_OFFSET: usize = 86;
const MAX_INTENT_WINDOW_SLOTS: u64 = 150;
/// A transfer to an owner with no active profile (see `check_recipient`).
const UNPROTECTED_RECIPIENT: u32 = 136;

#[cfg(not(feature = "no-entrypoint"))]
solana_program::entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo<'_>],
    data: &[u8],
) -> ProgramResult {
    if program_id != &VAULT_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let (tag, args) = data
        .split_at_checked(8)
        .ok_or(ProgramError::InvalidInstructionData)?;
    if tag == ENROLL {
        enroll(program_id, accounts, args)
    } else if tag == PREPARE && args.is_empty() {
        prepare(program_id, accounts)
    } else if tag == ACTIVATE {
        activate(program_id, accounts, args)
    } else if tag == CANDIDATE_OPEN {
        credential::open(accounts, args)
    } else if tag == CANDIDATE_PREPARE && args.is_empty() {
        credential::prepare(accounts)
    } else if tag == CANDIDATE_PROVE {
        credential::prove(accounts, args)
    } else if tag == CANDIDATE_ROTATE {
        credential::rotate(accounts, args)
    } else if tag == CANDIDATE_CLOSE && args.is_empty() {
        credential::close_expired(accounts)
    } else if tag == RECOVERY_CONFIGURE {
        recovery::configure(accounts, args)
    } else if tag == RECOVERY_REQUEST {
        recovery::request(accounts, args)
    } else if tag == RECOVERY_FINISH {
        recovery::finish(accounts, args)
    } else if tag == RECOVERY_VETO {
        recovery::veto(accounts, args)
    } else if tag == RECOVERY_CLEAR && args.is_empty() {
        recovery::clear(accounts)
    } else if tag == TRANSFER {
        transfer(program_id, accounts, args)
    } else if tag == MARKET_INIT && args.is_empty() {
        market::initialize(accounts)
    } else if tag == b"CFLNCH01" {
        launch::initialize(accounts, args)
    } else if tag == b"CFATAS01" && args.is_empty() {
        funding::prepare_accounts(accounts)
    } else if tag == pump::TRADE {
        pump::trade(accounts, args)
    } else if tag == pump::WITHDRAW {
        pump::withdraw(accounts, args)
    } else if tag == venue::SWAP {
        venue::swap(accounts, args)
    } else if tag == custody::DEPOSIT {
        custody::deposit(accounts, args)
    } else if tag == custody::WITHDRAW {
        custody::withdraw(accounts, args)
    } else if tag == b"CFQDEP01" {
        funding::deposit(accounts, args)
    } else if tag == b"CFQWDR01" {
        funding::withdraw(accounts, args)
    } else if tag == MARKET_SWAP {
        market::swap(accounts, args)
    } else if tag == MARKET_GRADUATE && args.is_empty() {
        market::graduate(accounts)
    } else if tag == b"CFEPOCH1" {
        market_rewards::publish(accounts, args)
    } else if tag == b"CFHOLD01" {
        market_rewards::claim_holder(accounts, args)
    } else if tag == CREATOR_CLAIM {
        market_rewards::claim_creator(accounts, args)
    } else if tag == PROTOCOL_CLAIM {
        market_rewards::claim_protocol(accounts, args)
    } else if tag == CREATOR_ATTEST {
        launch::attest(accounts, args)
    } else if tag == UPGRADE_PROPOSE {
        governance::propose(accounts, args)
    } else if tag == UPGRADE_APPROVE {
        governance::approve(accounts, args)
    } else if tag == UPGRADE_CANCEL {
        governance::cancel(accounts, args)
    } else if tag == UPGRADE_EXECUTE {
        governance::execute(accounts, args)
    } else {
        Err(ProgramError::InvalidInstructionData)
    }
}

fn proof_error(error: AuthorizationError) -> ProgramError {
    ProgramError::Custom(match error {
        AuthorizationError::MissingOwnerSignature => 1,
        AuthorizationError::UnexpectedContext => 2,
        AuthorizationError::Expired => 3,
        AuthorizationError::InvalidBounds => 4,
        AuthorizationError::InvalidPublicKey => 5,
        AuthorizationError::InvalidProof => 6,
        AuthorizationError::NonceExhausted => 7,
    })
}

fn enroll(program: &Pubkey, accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [owner, profile, system] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !owner.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if args.len() != 32 + KEY_BYTES || args[..32] == [0; 32] {
        return Err(ProgramError::InvalidInstructionData);
    }
    let (expected, bump) =
        Pubkey::find_program_address(&[PROFILE_SEED, owner.key.as_ref()], program);
    if profile.key != &expected {
        return Err(ProgramError::InvalidSeeds);
    }
    create_pda(
        owner,
        profile,
        system,
        program,
        KEY_END,
        &[PROFILE_SEED, owner.key.as_ref(), &[bump]],
    )?;
    let mut state = profile.try_borrow_mut_data()?;
    state[..8].copy_from_slice(PROFILE_DOMAIN);
    state[8..40].copy_from_slice(owner.key.as_ref());
    state[40..72].copy_from_slice(&args[..32]);
    state[72..KEY_START].fill(0);
    state[KEY_START..KEY_END].copy_from_slice(&args[32..]);
    Ok(())
}

fn prepare(program: &Pubkey, accounts: &[AccountInfo<'_>]) -> ProgramResult {
    let [payer, profile, system] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if profile.owner != program {
        return Err(ProgramError::IncorrectProgramId);
    }
    let (row, start) = {
        let state = profile.try_borrow_data()?;
        if state.len() < KEY_END || &state[..8] != PROFILE_DOMAIN || state[ACTIVE_OFFSET] != 0 {
            return Err(ProgramError::InvalidAccountData);
        }
        let owner = Pubkey::new_from_array(
            state[8..40]
                .try_into()
                .map_err(|_| ProgramError::InvalidAccountData)?,
        );
        let (expected, _) = Pubkey::find_program_address(&[PROFILE_SEED, owner.as_ref()], program);
        if profile.key != &expected {
            return Err(ProgramError::InvalidSeeds);
        }
        let row = usize::from(state[ROWS_OFFSET]);
        let start = KEY_END + row * PREPARED_ROW_BYTES;
        if row >= PREPARED_ROWS || start != state.len() {
            return Err(ProgramError::InvalidAccountData);
        }
        (row, start)
    };
    prepare_profile_row(program, payer, profile, system, row, start)?;
    profile.try_borrow_mut_data()?[ROWS_OFFSET] += 1;
    Ok(())
}

#[inline(never)]
fn prepare_profile_row<'a>(
    program: &Pubkey,
    payer: &AccountInfo<'a>,
    account: &AccountInfo<'a>,
    system: &AccountInfo<'a>,
    row: usize,
    start: usize,
) -> ProgramResult {
    let last = row + 1 == PREPARED_ROWS;
    let end = if last { ACTIVE_PROFILE_LEN } else { start + PREPARED_ROW_BYTES };
    grow_pda(payer, account, system, program, end)?;
    let mut state = account.try_borrow_mut_data()?;
    let (header, rows) = state.split_at_mut(start);
    let key = &header[KEY_START..KEY_END];
    prepare_row(key, row, &mut rows[..PREPARED_ROW_BYTES]).map_err(proof_error)?;
    if last {
        rows[PREPARED_ROW_BYTES..].copy_from_slice(&public_key_hash(key).map_err(proof_error)?);
    }
    Ok(())
}

fn activate(program: &Pubkey, accounts: &[AccountInfo<'_>], signature: &[u8]) -> ProgramResult {
    let [owner, profile] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !owner.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if signature.len() != SIGNATURE_BYTES || !profile.is_writable {
        return Err(ProgramError::InvalidInstructionData);
    }
    let (expected, _) = Pubkey::find_program_address(&[PROFILE_SEED, owner.key.as_ref()], program);
    if profile.key != &expected || profile.owner != program {
        return Err(ProgramError::InvalidSeeds);
    }
    let mut state = profile.try_borrow_mut_data()?;
    if state.len() != ACTIVE_PROFILE_LEN
        || &state[..8] != PROFILE_DOMAIN
        || state[8..40] != owner.key.to_bytes()
        || usize::from(state[ROWS_OFFSET]) != PREPARED_ROWS
        || state[ACTIVE_OFFSET] != 0
    {
        return Err(ProgramError::InvalidAccountData);
    }
    let deployment = state[40..72]
        .try_into()
        .map_err(|_| ProgramError::InvalidAccountData)?;
    let key = state[KEY_START..KEY_END]
        .try_into()
        .map_err(|_| ProgramError::InvalidAccountData)?;
    verify_enrollment_prepared(
        &deployment,
        &program.to_bytes(),
        &owner.key.to_bytes(),
        &profile.key.to_bytes(),
        key,
        &state[KEY_END..],
        signature,
    )
    .map_err(proof_error)?;
    state[ACTIVE_OFFSET] = 1;
    Ok(())
}

fn check_profile(owner: &AccountInfo<'_>, profile: &AccountInfo<'_>) -> Result<u8, ProgramError> {
    if !profile.is_writable {
        return Err(ProgramError::InvalidArgument);
    }
    check_profile_identity(owner, profile)
}

fn check_profile_identity(owner: &AccountInfo<'_>, profile: &AccountInfo<'_>) -> Result<u8, ProgramError> {
    if !owner.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !owner.is_writable {
        return Err(ProgramError::InvalidArgument);
    }
    let (expected, bump) =
        Pubkey::find_program_address(&[PROFILE_SEED, owner.key.as_ref()], &VAULT_ID);
    if profile.key != &expected || profile.owner != &VAULT_ID {
        return Err(ProgramError::InvalidSeeds);
    }
    Ok(bump)
}

fn check_active_profile(state: &[u8], owner: &[u8; 32]) -> ProgramResult {
    if state.len() != ACTIVE_PROFILE_LEN
        || &state[..8] != PROFILE_DOMAIN
        || &state[8..40] != owner
        || usize::from(state[ROWS_OFFSET]) != PREPARED_ROWS
        || state[ACTIVE_OFFSET] != 1
    {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(())
}

fn profile_epoch(state: &[u8]) -> u32 {
    u32::from_le_bytes(state[EPOCH_RANGE].try_into().unwrap())
}

#[inline(never)]
fn verify_intent(
    profile: &AccountInfo<'_>,
    mut context: Context,
    slot: u64,
    signature: &[u8],
) -> Result<u64, ProgramError> {
    if context.expiry_slot <= slot
        || context.expiry_slot.saturating_sub(slot) > MAX_INTENT_WINDOW_SLOTS
    {
        return Err(proof_error(AuthorizationError::Expired));
    }
    let state = profile.try_borrow_data()?;
    check_active_profile(&state, &context.owner)?;
    context.epoch = u64::from(profile_epoch(&state));
    context.deployment = state[40..72]
        .try_into()
        .map_err(|_| ProgramError::InvalidAccountData)?;
    let parameters = Profile {
        deployment: &context.deployment,
        program: &context.program,
        owner: &context.owner,
        address: &context.profile,
        epoch: context.epoch,
        next_nonce: read_u64(&state[72..80])?,
        public_key: &state[KEY_START..KEY_END],
    };
    verify_prepared(
        &parameters,
        true,
        &context,
        slot,
        &state[KEY_END..],
        signature,
    )
    .map_err(proof_error)
}

fn read_u64(bytes: &[u8]) -> Result<u64, ProgramError> {
    Ok(u64::from_le_bytes(
        bytes
            .try_into()
            .map_err(|_| ProgramError::InvalidInstructionData)?,
    ))
}

fn commit_nonce(profile: &AccountInfo<'_>, next_nonce: u64) -> ProgramResult {
    profile.try_borrow_mut_data()?[72..80].copy_from_slice(&next_nonce.to_le_bytes());
    Ok(())
}

fn transfer(program: &Pubkey, accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [
        owner,
        profile,
        source,
        mint,
        destination,
        permit,
        extra,
        policy,
        hook,
        vault,
        token,
        system,
        recipient @ ..,
    ] = accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if args.len() != 24 + SIGNATURE_BYTES {
        return Err(ProgramError::InvalidInstructionData);
    }
    let profile_bump = check_profile(owner, profile)?;
    let mint_state = checked_hook_mint(mint)?;
    let source_state = checked_hook_account(source, mint.key)?;
    let destination_state = checked_hook_account(destination, mint.key)?;
    check_recipient(&destination_state.owner, owner.key, profile.key, recipient)?;
    let authority = if source_state.owner == *owner.key {
        owner
    } else if source_state.owner == *profile.key {
        profile
    } else {
        return Err(ProgramError::IllegalOwner);
    };

    let amount = read_u64(&args[..8])?;
    let expiry = read_u64(&args[16..24])?;
    let slot = Clock::get()?.slot;
    let next_nonce = verify_intent(
        profile,
        Context {
            operation: if authority.key == profile.key {
                Operation::Withdraw
            } else {
                Operation::Transfer
            },
            deployment: [0; 32],
            program: program.to_bytes(),
            owner: owner.key.to_bytes(),
            profile: profile.key.to_bytes(),
            source: source.key.to_bytes(),
            destination: destination.key.to_bytes(),
            input_mint: mint.key.to_bytes(),
            output_mint: mint.key.to_bytes(),
            market: [0; 32],
            epoch: 0,
            nonce: read_u64(&args[8..16])?,
            expiry_slot: expiry,
            max_input: amount,
            min_output: amount,
            max_fee: 0,
        },
        slot,
        &args[24..],
    )?;
    let profile_seeds = [PROFILE_SEED, owner.key.as_ref(), &[profile_bump]];
    HookedTransfer {
        payer: owner,
        source,
        mint,
        destination,
        authority,
        permit,
        extra,
        policy,
        hook,
        vault,
        token,
        system,
    }
    .execute(amount, mint_state.decimals, expiry, &[&profile_seeds])?;
    commit_nonce(profile, next_nonce)
}

/// Tokens may only move to an owner that already has post-quantum protection: the sender's own
/// wallet or custody, or a wallet (or its custody) whose profile is active. A wallet with no active
/// profile could be enrolled later by whoever holds its Ed25519 key, so nothing is sent to one.
/// For another owner, the caller passes that owner's profile account after the fixed accounts.
fn check_recipient(holder: &Pubkey, owner: &Pubkey, profile: &Pubkey, recipient: &[AccountInfo<'_>]) -> ProgramResult {
    if holder == owner || holder == profile {
        return Ok(());
    }
    let [recipient_profile] = recipient else {
        return Err(ProgramError::Custom(UNPROTECTED_RECIPIENT));
    };
    if recipient_profile.owner != &VAULT_ID {
        return Err(ProgramError::Custom(UNPROTECTED_RECIPIENT));
    }
    let state = recipient_profile.try_borrow_data()?;
    if state.len() != ACTIVE_PROFILE_LEN {
        return Err(ProgramError::Custom(UNPROTECTED_RECIPIENT));
    }
    let wallet: [u8; 32] = state[8..40].try_into().map_err(|_| ProgramError::InvalidAccountData)?;
    check_active_profile(&state, &wallet).map_err(|_| ProgramError::Custom(UNPROTECTED_RECIPIENT))?;
    let expected = Pubkey::find_program_address(&[PROFILE_SEED, &wallet], &VAULT_ID).0;
    if recipient_profile.key != &expected || (holder.as_array() != &wallet && holder != &expected) {
        return Err(ProgramError::Custom(UNPROTECTED_RECIPIENT));
    }
    Ok(())
}

struct HookedTransfer<'a, 'info> {
    payer: &'a AccountInfo<'info>,
    source: &'a AccountInfo<'info>,
    mint: &'a AccountInfo<'info>,
    destination: &'a AccountInfo<'info>,
    authority: &'a AccountInfo<'info>,
    permit: &'a AccountInfo<'info>,
    extra: &'a AccountInfo<'info>,
    policy: &'a AccountInfo<'info>,
    hook: &'a AccountInfo<'info>,
    vault: &'a AccountInfo<'info>,
    token: &'a AccountInfo<'info>,
    system: &'a AccountInfo<'info>,
}

impl HookedTransfer<'_, '_> {
    #[inline(never)]
    fn execute(
        &self,
        amount: u64,
        decimals: u8,
        expiry_slot: u64,
        signer_seeds: &[&[&[u8]]],
    ) -> ProgramResult {
        let Self {
            payer,
            source,
            mint,
            destination,
            authority,
            permit,
            extra,
            policy,
            hook,
            vault,
            token,
            system,
        } = *self;
        if source.key == destination.key
            || !source.is_writable
            || !destination.is_writable
            || !permit.is_writable
        {
            return Err(ProgramError::InvalidArgument);
        }
        if token.key != &spl_token_2022_interface::ID
            || !token.executable
            || hook.key != &HOOK_ID
            || !hook.executable
            || vault.key != &VAULT_ID
            || !vault.executable
            || extra.owner != hook.key
            || *extra.key != get_extra_account_metas_address(mint.key, hook.key)
        {
            return Err(ProgramError::IncorrectProgramId);
        }
        check_system(system)?;
        let (expected_permit, bump) = Pubkey::find_program_address(
            &[PERMIT_SEED, source.key.as_ref(), destination.key.as_ref()],
            &VAULT_ID,
        );
        if permit.key != &expected_permit {
            return Err(ProgramError::InvalidSeeds);
        }
        if permit.owner != &VAULT_ID {
            create_pda(
                payer,
                permit,
                system,
                &VAULT_ID,
                PERMIT_LEN,
                &[
                    PERMIT_SEED,
                    source.key.as_ref(),
                    destination.key.as_ref(),
                    &[bump],
                ],
            )?;
        }
        {
            let mut data = permit.try_borrow_mut_data()?;
            if data.len() != PERMIT_LEN || !data.iter().all(|byte| *byte == 0) {
                return Err(ProgramError::InvalidAccountData);
            }
            data.copy_from_slice(
                &Permit {
                    source: source.key,
                    mint: mint.key,
                    destination: destination.key,
                    authority: authority.key,
                    amount,
                    expiry_slot,
                }
                .encode(),
            );
        }
        let mut ix = transfer_checked(
            token.key,
            source.key,
            mint.key,
            destination.key,
            authority.key,
            &[],
            amount,
            decimals,
        )?;
        let mut infos = vec![
            source.clone(),
            mint.clone(),
            destination.clone(),
            authority.clone(),
        ];
        add_extra_accounts_for_execute_cpi(
            &mut ix,
            &mut infos,
            hook.key,
            source.clone(),
            mint.clone(),
            destination.clone(),
            authority.clone(),
            amount,
            &[
                extra.clone(),
                policy.clone(),
                hook.clone(),
                vault.clone(),
                permit.clone(),
            ],
        )?;
        infos.push(token.clone());
        invoke_signed(&ix, &infos, signer_seeds)?;
        permit.try_borrow_mut_data()?.fill(0);
        Ok(())
    }
}

fn checked_hook_account(info: &AccountInfo<'_>, mint: &Pubkey) -> Result<Account, ProgramError> {
    if info.owner != &spl_token_2022_interface::ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let data = info.try_borrow_data()?;
    let unpacked = StateWithExtensions::<Account>::unpack(&data)?;
    // ImmutableOwner: otherwise a classical (Ed25519) owner signature could reassign the account,
    // and its hooked balance, without any transfer reaching the hook. Associated accounts carry it.
    unpacked.get_extension::<ImmutableOwner>().map_err(|_| ProgramError::InvalidAccountData)?;
    let state = unpacked.base;
    if state.mint != *mint || state.state != AccountState::Initialized {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(state)
}

fn checked_hook_mint(mint: &AccountInfo<'_>) -> Result<Mint, ProgramError> {
    if mint.owner != &spl_token_2022_interface::ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let data = mint.try_borrow_data()?;
    let state = StateWithExtensions::<Mint>::unpack(&data)?;
    let hook = state.get_extension::<TransferHook>()?;
    if state.base.freeze_authority.is_some()
        || Option::<Pubkey>::from(hook.program_id) != Some(HOOK_ID)
        || Option::<Pubkey>::from(hook.authority).is_some()
        || state.get_extension_types()?.iter().any(|kind| {
            !matches!(
                kind,
                ExtensionType::TransferHook
                    | ExtensionType::MetadataPointer
                    | ExtensionType::TokenMetadata
            )
        })
    {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(state.base)
}
