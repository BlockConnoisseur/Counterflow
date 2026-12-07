use solana_program::{
    account_info::AccountInfo,
    entrypoint::ProgramResult,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    sysvar::Sysvar,
};
use solana_system_interface::{instruction, program};

// Deterministic test addresses unless a deployment names its program keys at compile time
// (`COUNTERFLOW_VAULT_ID`, `COUNTERFLOW_HOOK_ID`, base58). Both programs must be built with the
// same pair: each checks the other's identity on CPI.
pub const FIXTURE_VAULT_ID: Pubkey = Pubkey::new_from_array([71; 32]);
pub const FIXTURE_HOOK_ID: Pubkey = Pubkey::new_from_array([72; 32]);
pub const VAULT_ID: Pubkey = match option_env!("COUNTERFLOW_VAULT_ID") {
    Some(key) => Pubkey::from_str_const(key),
    None => FIXTURE_VAULT_ID,
};
pub const HOOK_ID: Pubkey = match option_env!("COUNTERFLOW_HOOK_ID") {
    Some(key) => Pubkey::from_str_const(key),
    None => FIXTURE_HOOK_ID,
};
pub const PROFILE_SEED: &[u8] = b"cf-profile";
pub const POLICY_SEED: &[u8] = b"mint-policy";
pub const PERMIT_SEED: &[u8] = b"transfer-permit";
pub const POLICY_DOMAIN: &[u8; 8] = b"CFPOL001";
pub const PERMIT_DOMAIN: &[u8; 8] = b"CFPRM001";
pub const POLICY_LEN: usize = 40;
pub const PERMIT_LEN: usize = 152;
pub const INIT_HOOK: &[u8; 8] = b"CFHINIT1";
pub const ENROLL: &[u8; 8] = b"CFENR002";
pub const PREPARE: &[u8; 8] = b"CFPRE002";
pub const ACTIVATE: &[u8; 8] = b"CFACT002";
pub const CANDIDATE_SEED: &[u8] = b"cf-credential";
pub const CANDIDATE_OPEN: &[u8; 8] = b"CFKEYOP1";
pub const CANDIDATE_PREPARE: &[u8; 8] = b"CFKEYPR1";
pub const CANDIDATE_PROVE: &[u8; 8] = b"CFKEYPF1";
pub const CANDIDATE_ROTATE: &[u8; 8] = b"CFKEYRT1";
pub const CANDIDATE_CLOSE: &[u8; 8] = b"CFKEYCL1";
pub const RECOVERY_SEED: &[u8] = b"cf-recovery";
pub const RECOVERY_CONFIGURE: &[u8; 8] = b"CFRCCFG1";
pub const RECOVERY_REQUEST: &[u8; 8] = b"CFRCREQ1";
pub const RECOVERY_FINISH: &[u8; 8] = b"CFRCEND1";
pub const RECOVERY_VETO: &[u8; 8] = b"CFRCVTO1";
pub const RECOVERY_CLEAR: &[u8; 8] = b"CFRCCLR1";
pub const TRANSFER: &[u8; 8] = b"CFXFR001";
pub const MARKET_SEED: &[u8] = b"cf-market";
pub const MARKET_INIT: &[u8; 8] = b"CFMKINI3";
pub const CREATOR_CLAIM: &[u8; 8] = b"CFCREAT1";
pub const PROTOCOL_CLAIM: &[u8; 8] = b"CFPROT01";
pub const UPGRADE_PROPOSE: &[u8; 8] = b"CFUPGP01";
pub const UPGRADE_CANCEL: &[u8; 8] = b"CFUPGC01";
pub const UPGRADE_APPROVE: &[u8; 8] = b"CFUPGA01";
pub const UPGRADE_EXECUTE: &[u8; 8] = b"CFUPGX01";
pub const CREATOR_ATTEST: &[u8; 8] = b"CFATTST1";
pub const MARKET_SWAP: &[u8; 8] = b"CFMKSWP1";
pub const MARKET_GRADUATE: &[u8; 8] = b"CFMKGRA1";

pub fn check_system(system: &AccountInfo<'_>) -> ProgramResult {
    if system.key != &program::ID || !system.executable {
        return Err(ProgramError::IncorrectProgramId);
    }
    Ok(())
}

/// Canonical callers validate the target PDA and pass its signer seeds.
/// Handle a zero-data, pre-funded system account without letting donations block creation.
pub fn create_pda<'a>(
    payer: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    system: &AccountInfo<'a>,
    owner: &Pubkey,
    len: usize,
    seeds: &[&[u8]],
) -> ProgramResult {
    check_system(system)?;
    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !payer.is_writable || !target.is_writable || payer.key == target.key {
        return Err(ProgramError::InvalidArgument);
    }
    if target.owner != &program::ID || !target.data_is_empty() {
        return Err(ProgramError::AccountAlreadyInitialized);
    }

    let required = Rent::get()?.minimum_balance(len);
    let funding = required.saturating_sub(target.lamports());
    if funding != 0 {
        invoke(
            &instruction::transfer(payer.key, target.key, funding),
            &[payer.clone(), target.clone(), system.clone()],
        )?;
    }
    invoke_signed(
        &instruction::allocate(target.key, len as u64),
        &[target.clone(), system.clone()],
        &[seeds],
    )?;
    invoke_signed(
        &instruction::assign(target.key, owner),
        &[target.clone(), system.clone()],
        &[seeds],
    )
}

pub struct Permit<'a> {
    pub source: &'a Pubkey,
    pub mint: &'a Pubkey,
    pub destination: &'a Pubkey,
    pub authority: &'a Pubkey,
    pub amount: u64,
    pub expiry_slot: u64,
}

impl Permit<'_> {
    pub fn encode(&self) -> [u8; PERMIT_LEN] {
        let mut bytes = [0; PERMIT_LEN];
        bytes[..8].copy_from_slice(PERMIT_DOMAIN);
        for (chunk, account) in bytes[8..136].chunks_exact_mut(32).zip([
            self.source, self.mint, self.destination, self.authority,
        ]) {
            chunk.copy_from_slice(account.as_ref());
        }
        bytes[136..144].copy_from_slice(&self.amount.to_le_bytes());
        bytes[144..].copy_from_slice(&self.expiry_slot.to_le_bytes());
        bytes
    }
}


pub fn grow_pda<'a>(
    payer: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    system: &AccountInfo<'a>,
    owner: &Pubkey,
    len: usize,
) -> ProgramResult {
    check_system(system)?;
    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !payer.is_writable || !target.is_writable || payer.key == target.key
        || target.owner != owner || len <= target.data_len()
    {
        return Err(ProgramError::InvalidArgument);
    }
    let funding = Rent::get()?.minimum_balance(len).saturating_sub(target.lamports());
    if funding != 0 {
        invoke(
            &instruction::transfer(payer.key, target.key, funding),
            &[payer.clone(), target.clone(), system.clone()],
        )?;
    }
    target.resize(len)
}
