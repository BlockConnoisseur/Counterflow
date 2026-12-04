//! Mandatory Token-2022 hook for the local runtime proof of concept. The mint's
//! original authority provisions immutable policy and resolver accounts. A separate
//! vault program owns an ephemeral permit for each source and destination.

use counterflow_runtime_common::{
    HOOK_ID, INIT_HOOK, PERMIT_DOMAIN, PERMIT_LEN, PERMIT_SEED, POLICY_DOMAIN, POLICY_LEN,
    POLICY_SEED, VAULT_ID, create_pda,
};
use solana_program::{
    account_info::AccountInfo, clock::Clock, entrypoint::ProgramResult,
    program_error::ProgramError, pubkey::Pubkey, sysvar::Sysvar,
};
use spl_tlv_account_resolution::{
    account::ExtraAccountMeta, seeds::Seed, state::ExtraAccountMetaList,
};
use spl_token_2022_interface::{
    extension::{
        BaseStateWithExtensions, ExtensionType, StateWithExtensions,
        transfer_hook::{TransferHook, TransferHookAccount},
    },
    state::{Account, Mint},
};
use spl_transfer_hook_interface::{
    collect_extra_account_metas_signer_seeds, get_extra_account_metas_address,
    get_extra_account_metas_address_and_bump_seed,
    instruction::{ExecuteInstruction, TransferHookInstruction},
};

#[cfg(not(feature = "no-entrypoint"))]
solana_program::entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo<'_>],
    data: &[u8],
) -> ProgramResult {
    if program_id != &HOOK_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    if data == INIT_HOOK {
        return initialize(program_id, accounts);
    }
    validate_execute(program_id, accounts, data, Clock::get()?.slot)
}

fn initialize(program: &Pubkey, accounts: &[AccountInfo<'_>]) -> ProgramResult {
    let [payer, mint, extra, policy, vault, system] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !spl_token_2022_interface::check_id(mint.owner)
        || vault.key != &VAULT_ID
        || !vault.executable
    {
        return Err(ProgramError::IncorrectProgramId);
    }
    {
        let mint_data = mint.try_borrow_data()?;
        let state = StateWithExtensions::<Mint>::unpack(&mint_data)?;
        if state.base.mint_authority != Some(*payer.key).into()
            || state.base.freeze_authority.is_some()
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
        let hook = state.get_extension::<TransferHook>()?;
        if Option::<Pubkey>::from(hook.program_id) != Some(*program)
            || Option::<Pubkey>::from(hook.authority).is_some()
        {
            return Err(ProgramError::InvalidAccountData);
        }
    }
    let (expected_policy, policy_bump) =
        Pubkey::find_program_address(&[POLICY_SEED, mint.key.as_ref()], program);
    let (expected_extra, extra_bump) =
        get_extra_account_metas_address_and_bump_seed(mint.key, program);
    if policy.key != &expected_policy || extra.key != &expected_extra {
        return Err(ProgramError::InvalidSeeds);
    }

    let meta = [
        ExtraAccountMeta::new_with_pubkey(policy.key, false, false)?,
        ExtraAccountMeta::new_with_pubkey(vault.key, false, false)?,
        ExtraAccountMeta::new_external_pda_with_seeds(
            6,
            &[
                Seed::Literal {
                    bytes: PERMIT_SEED.to_vec(),
                },
                Seed::AccountKey { index: 0 },
                Seed::AccountKey { index: 2 },
            ],
            false,
            false,
        )?,
    ];
    create_pda(
        payer,
        policy,
        system,
        program,
        POLICY_LEN,
        &[POLICY_SEED, mint.key.as_ref(), &[policy_bump]],
    )?;
    create_pda(
        payer,
        extra,
        system,
        program,
        ExtraAccountMetaList::size_of(meta.len())?,
        &collect_extra_account_metas_signer_seeds(mint.key, &[extra_bump]),
    )?;
    let mut policy_data = policy.try_borrow_mut_data()?;
    policy_data[..8].copy_from_slice(POLICY_DOMAIN);
    policy_data[8..].copy_from_slice(vault.key.as_ref());
    ExtraAccountMetaList::init::<ExecuteInstruction>(&mut extra.try_borrow_mut_data()?, &meta)
}

/// Required account order is source, mint, destination, authority, validation list,
/// immutable mint policy PDA, fixed vault executable, and temporary vault permit PDA. The vault adapter writes
/// the permit immediately before a single transfer CPI and clears it before returning.
/// Do not approve a deployment until both steps, the clearing semantics, and admission
/// of wallet versus vault actions have been verified in a runtime test.
pub fn validate_execute(
    program_id: &Pubkey,
    accounts: &[AccountInfo<'_>],
    data: &[u8],
    current_slot: u64,
) -> Result<(), ProgramError> {
    let TransferHookInstruction::Execute { amount } = TransferHookInstruction::unpack(data)? else {
        return Err(ProgramError::InvalidInstructionData);
    };
    if amount == 0 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let [
        source,
        mint,
        destination,
        authority,
        extra,
        policy,
        vault_info,
        permit,
    ] = accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if source.key == destination.key
        || !spl_token_2022_interface::check_id(source.owner)
        || !spl_token_2022_interface::check_id(mint.owner)
        || !spl_token_2022_interface::check_id(destination.owner)
    {
        return Err(ProgramError::IncorrectProgramId);
    }
    let source_data = source.try_borrow_data()?;
    let source_state = StateWithExtensions::<Account>::unpack(&source_data)?;
    if !bool::from(
        source_state
            .get_extension::<TransferHookAccount>()?
            .transferring,
    ) || source_state.base.mint != *mint.key
        || source_state.base.owner != *authority.key
    {
        return Err(ProgramError::InvalidAccountData);
    }
    let destination_data = destination.try_borrow_data()?;
    let destination_state = StateWithExtensions::<Account>::unpack(&destination_data)?;
    let mint_data = mint.try_borrow_data()?;
    let mint_state = StateWithExtensions::<Mint>::unpack(&mint_data)?;
    let active_hook =
        Option::<Pubkey>::from(mint_state.get_extension::<TransferHook>()?.program_id);
    if destination_state.base.mint != *mint.key
        || active_hook != Some(*program_id)
        || !bool::from(
            destination_state
                .get_extension::<TransferHookAccount>()?
                .transferring,
        )
    {
        return Err(ProgramError::InvalidAccountData);
    }
    let (policy_key, _) =
        Pubkey::find_program_address(&[POLICY_SEED, mint.key.as_ref()], program_id);
    if *extra.key != get_extra_account_metas_address(mint.key, program_id)
        || extra.owner != program_id
        || *policy.key != policy_key
        || policy.owner != program_id
    {
        return Err(ProgramError::IncorrectProgramId);
    }
    let policy_data = policy.try_borrow_data()?;
    if policy_data.len() != POLICY_LEN || &policy_data[..8] != POLICY_DOMAIN {
        return Err(ProgramError::InvalidAccountData);
    }
    let vault = Pubkey::new_from_array(
        policy_data[8..]
            .try_into()
            .map_err(|_| ProgramError::InvalidAccountData)?,
    );
    if vault != VAULT_ID || vault_info.key != &vault || !vault_info.executable {
        return Err(ProgramError::IncorrectProgramId);
    }
    let (permit_key, _) = Pubkey::find_program_address(
        &[PERMIT_SEED, source.key.as_ref(), destination.key.as_ref()],
        &vault,
    );
    if permit.owner != &vault || *permit.key != permit_key {
        return Err(ProgramError::IncorrectProgramId);
    }
    validate_permit(
        &permit.try_borrow_data()?,
        source.key,
        mint.key,
        destination.key,
        authority.key,
        amount,
        current_slot,
    )
}

fn validate_permit(
    data: &[u8],
    source: &Pubkey,
    mint: &Pubkey,
    destination: &Pubkey,
    authority: &Pubkey,
    amount: u64,
    slot: u64,
) -> Result<(), ProgramError> {
    if data.len() != PERMIT_LEN || &data[..8] != PERMIT_DOMAIN {
        return Err(ProgramError::InvalidAccountData);
    }
    let stored_amount = u64::from_le_bytes(
        data[136..144]
            .try_into()
            .map_err(|_| ProgramError::InvalidAccountData)?,
    );
    let expiry = u64::from_le_bytes(
        data[144..152]
            .try_into()
            .map_err(|_| ProgramError::InvalidAccountData)?,
    );
    if data[8..40] != source.to_bytes()
        || data[40..72] != mint.to_bytes()
        || data[72..104] != destination.to_bytes()
        || data[104..136] != authority.to_bytes()
        || amount != stored_amount
        || slot >= expiry
    {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permit_binds_both_accounts_mint_authority_amount_and_expiry() {
        let source = Pubkey::new_from_array([1; 32]);
        let mint = Pubkey::new_from_array([2; 32]);
        let destination = Pubkey::new_from_array([3; 32]);
        let authority = Pubkey::new_from_array([4; 32]);
        let mut data = Vec::from(PERMIT_DOMAIN.as_slice());
        for key in [source, mint, destination, authority] {
            data.extend_from_slice(key.as_ref());
        }
        data.extend_from_slice(&21u64.to_le_bytes());
        data.extend_from_slice(&90u64.to_le_bytes());
        assert_eq!(
            validate_permit(&data, &source, &mint, &destination, &authority, 21, 89),
            Ok(())
        );
        assert!(validate_permit(&data, &source, &mint, &destination, &authority, 22, 89).is_err());
        assert!(validate_permit(&data, &source, &mint, &destination, &authority, 21, 90).is_err());
        assert!(validate_permit(&data, &source, &mint, &source, &authority, 21, 89).is_err());
        assert!(validate_permit(&data, &source, &mint, &destination, &mint, 21, 89).is_err());
    }
}
