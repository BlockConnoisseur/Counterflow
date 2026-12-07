//! Native authorization kernel. The caller must derive the trusted execution context from
//! checked on-chain accounts, enforce the conventional signer and commit the asset action
//! and the returned nonce together. This crate does not transfer funds.

use solana_ml_dsa::ml_dsa_44::{
    PreparedVerifyingKey, Signature as RuntimeSignature, VerifyingKey,
};

pub const KEY_BYTES: usize = 1_312;
pub const SIGNATURE_BYTES: usize = 2_420;
const DOMAIN: &[u8] = b"counterflow.intent";
const SCHEMA: u8 = 1;
const PAYLOAD_BYTES: usize = DOMAIN.len() + 2 + 9 * 32 + 6 * 8;

pub type Id = [u8; 32];

#[repr(u8)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Operation {
    Transfer = 1,
    Swap = 2,
    Withdraw = 3,
    CurveBuy = 4,
    CurveSell = 5,
    AmmBuy = 6,
    AmmSell = 7,
}

/// The context supplied by a trusted adapter. Destination and amount refer to actual token accounts
/// and base units. A zero market or output mint is valid only for a route with no such account.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Context {
    pub operation: Operation,
    pub deployment: Id,
    pub program: Id,
    pub owner: Id,
    pub profile: Id,
    pub source: Id,
    pub destination: Id,
    pub input_mint: Id,
    pub output_mint: Id,
    pub market: Id,
    pub epoch: u64,
    pub nonce: u64,
    pub expiry_slot: u64,
    pub max_input: u64,
    pub min_output: u64,
    pub max_fee: u64,
}

impl Context {
    pub fn signing_bytes(&self) -> [u8; PAYLOAD_BYTES] {
        let mut bytes = [0; PAYLOAD_BYTES];
        bytes[..DOMAIN.len()].copy_from_slice(DOMAIN);
        let mut tail = &mut bytes[DOMAIN.len()..];
        tail[0] = SCHEMA;
        tail[1] = self.operation as u8;
        tail = &mut tail[2..];
        for field in [
            self.deployment,
            self.program,
            self.owner,
            self.profile,
            self.source,
            self.destination,
            self.input_mint,
            self.output_mint,
            self.market,
        ] {
            let (slot, rest) = tail.split_at_mut(field.len());
            slot.copy_from_slice(&field);
            tail = rest;
        }
        for field in [
            self.epoch,
            self.nonce,
            self.expiry_slot,
            self.max_input,
            self.min_output,
            self.max_fee,
        ] {
            let (slot, rest) = tail.split_at_mut(8);
            slot.copy_from_slice(&field.to_le_bytes());
            tail = rest;
        }
        bytes
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum AuthorizationError {
    MissingOwnerSignature,
    UnexpectedContext,
    Expired,
    InvalidBounds,
    InvalidPublicKey,
    InvalidProof,
    NonceExhausted,
}

pub struct Profile<'a> {
    pub deployment: &'a Id,
    pub program: &'a Id,
    pub owner: &'a Id,
    pub address: &'a Id,
    pub epoch: u64,
    pub next_nonce: u64,
    pub public_key: &'a [u8],
}

/// Verify the proof against the exact execution context and return the next sequence number.
/// Reserve or consume that number in the atomic asset-moving instruction, never in a UI.
pub fn verify(
    profile: &Profile<'_>,
    owner_signed: bool,
    context: &Context,
    current_slot: u64,
    signature: &[u8],
) -> Result<u64, AuthorizationError> {
    validate_context(profile, owner_signed, context, current_slot)?;
    verify_bytes(profile.public_key, &context.signing_bytes(), signature)?;
    next_nonce(context.nonce)
}

/// Verify an exact intent using the authenticated prepared cache of this profile.
pub fn verify_prepared(
    profile: &Profile<'_>,
    owner_signed: bool,
    context: &Context,
    current_slot: u64,
    prepared: &[u8],
    signature: &[u8],
) -> Result<u64, AuthorizationError> {
    validate_context(profile, owner_signed, context, current_slot)?;
    verify_prepared_bytes(prepared, &context.signing_bytes(), signature)?;
    next_nonce(context.nonce)
}

fn next_nonce(nonce: u64) -> Result<u64, AuthorizationError> {
    nonce.checked_add(1).ok_or(AuthorizationError::NonceExhausted)
}

fn validate_context(
    profile: &Profile<'_>, owner_signed: bool, context: &Context, current_slot: u64
) -> Result<(), AuthorizationError> {
    use AuthorizationError as Error;
    if !owner_signed {
        return Err(Error::MissingOwnerSignature);
    }
    if &context.deployment != profile.deployment
        || &context.program != profile.program
        || &context.owner != profile.owner
        || &context.profile != profile.address
        || context.epoch != profile.epoch
        || context.nonce != profile.next_nonce
    {
        return Err(Error::UnexpectedContext);
    }
    if context.expiry_slot <= current_slot {
        return Err(Error::Expired);
    }
    if context.max_input == 0
        || (context.operation != Operation::CurveSell && context.max_fee > context.max_input)
    {
        return Err(Error::InvalidBounds);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ml_dsa::{
        MlDsa44, Seed, Signature, SigningKey,
        signature::{Keypair, Signer},
    };

    const CONTEXT: Context = Context {
        operation: Operation::Swap,
        deployment: [1; 32],
        program: [2; 32],
        owner: [3; 32],
        profile: [4; 32],
        source: [5; 32],
        destination: [6; 32],
        input_mint: [7; 32],
        output_mint: [8; 32],
        market: [9; 32],
        epoch: 2,
        nonce: 17,
        expiry_slot: 400,
        max_input: 2_000_000,
        min_output: 1_000_000,
        max_fee: 20_000,
    };

    #[test]
    fn verifies_only_the_signed_intent() {
        let key = SigningKey::<MlDsa44>::from_seed(&Seed::from([91; 32]));
        let public_key = key.verifying_key().encode();
        let signature: Signature<MlDsa44> = key.sign(&CONTEXT.signing_bytes());
        let wire = CONTEXT.signing_bytes();
        let wire_hex: String = wire.iter().map(|value| format!("{value:02x}")).collect();
        assert_eq!(
            wire_hex,
            include_str!("../fixtures/native-intent.hex").trim()
        );
        let proof = signature.encode();
        assert_eq!(public_key.len(), KEY_BYTES);
        assert_eq!(proof.len(), SIGNATURE_BYTES);
        let mut profile = Profile {
            deployment: &CONTEXT.deployment,
            program: &CONTEXT.program,
            owner: &CONTEXT.owner,
            address: &CONTEXT.profile,
            epoch: CONTEXT.epoch,
            next_nonce: CONTEXT.nonce,
            public_key: &public_key,
        };
        assert_eq!(verify(&profile, true, &CONTEXT, 394, &proof), Ok(18));
        assert_eq!(
            verify(&profile, false, &CONTEXT, 394, &proof),
            Err(AuthorizationError::MissingOwnerSignature)
        );
        assert_eq!(
            verify(&profile, true, &CONTEXT, 400, &proof),
            Err(AuthorizationError::Expired)
        );
        assert_eq!(
            verify(&profile, true, &CONTEXT, 394, &proof[..40]),
            Err(AuthorizationError::InvalidProof)
        );
        for altered in [
            Context {
                destination: [22; 32],
                ..CONTEXT
            },
            Context {
                min_output: 1,
                ..CONTEXT
            },
            Context {
                market: [36; 32],
                ..CONTEXT
            },
            Context {
                operation: Operation::Withdraw,
                ..CONTEXT
            },
        ] {
            assert_eq!(
                verify(&profile, true, &altered, 394, &proof),
                Err(AuthorizationError::InvalidProof)
            );
        }
        profile.next_nonce = 18;
        assert_eq!(
            verify(&profile, true, &CONTEXT, 394, &proof),
            Err(AuthorizationError::UnexpectedContext)
        );
    }
}

pub const ENROLLMENT_BYTES: usize = b"counterflow.enroll".len() + 1 + 4 * 32 + KEY_BYTES;

/// Key proof of possession for the immutable first enrollment.
pub fn enrollment_bytes(
    deployment: &Id,
    program: &Id,
    owner: &Id,
    profile: &Id,
    key: &[u8; KEY_BYTES],
) -> [u8; ENROLLMENT_BYTES] {
    let mut bytes = [0; ENROLLMENT_BYTES];
    let domain = b"counterflow.enroll";
    bytes[..domain.len()].copy_from_slice(domain);
    let mut offset = domain.len();
    bytes[offset] = SCHEMA;
    offset += 1;
    for account in [deployment, program, owner, profile] {
        bytes[offset..offset + 32].copy_from_slice(account);
        offset += 32;
    }
    bytes[offset..].copy_from_slice(key);
    bytes
}

pub fn verify_enrollment(
    deployment: &Id,
    program: &Id,
    owner: &Id,
    profile: &Id,
    key: &[u8; KEY_BYTES],
    signature: &[u8],
) -> Result<(), AuthorizationError> {
    verify_bytes(
        key,
        &enrollment_bytes(deployment, program, owner, profile, key),
        signature,
    )
}

fn verify_bytes(key: &[u8], message: &[u8], signature: &[u8]) -> Result<(), AuthorizationError> {
    let public_key = VerifyingKey::<false>::ref_from_bytes(key)
        .map_err(|_| AuthorizationError::InvalidPublicKey)?;
    let signature = RuntimeSignature::ref_from_bytes(signature)
        .map_err(|_| AuthorizationError::InvalidProof)?;
    public_key
        .verify(message, signature)
        .map_err(|_| AuthorizationError::InvalidProof)
}


pub const PREPARED_BYTES: usize = PreparedVerifyingKey::<false>::BYTE_LEN;
pub const PREPARED_ROW_BYTES: usize = PreparedVerifyingKey::<false>::ROW_BYTE_LEN;
pub const PREPARED_ROWS: usize = 4;

pub fn prepare_row(key: &[u8], index: usize, storage: &mut [u8]) -> Result<(), AuthorizationError> {
    let verifier = VerifyingKey::<false>::ref_from_bytes(key)
        .map_err(|_| AuthorizationError::InvalidPublicKey)?;
    let row = PreparedVerifyingKey::<false>::borrow_row_mut(storage)
        .map_err(|_| AuthorizationError::InvalidPublicKey)?;
    verifier.prepare_row_into(index, row).map_err(|_| AuthorizationError::InvalidPublicKey)
}

pub fn public_key_hash(key: &[u8]) -> Result<[u8; 64], AuthorizationError> {
    Ok(VerifyingKey::<false>::ref_from_bytes(key)
        .map_err(|_| AuthorizationError::InvalidPublicKey)?.public_key_hash())
}

pub fn verify_enrollment_prepared(
    deployment: &Id, program: &Id, owner: &Id, profile: &Id, key: &[u8; KEY_BYTES],
    prepared: &[u8], signature: &[u8],
) -> Result<(), AuthorizationError> {
    verify_prepared_bytes(
        prepared, &enrollment_bytes(deployment, program, owner, profile, key), signature,
    )
}

fn verify_prepared_bytes(prepared: &[u8], message: &[u8], signature: &[u8]) -> Result<(), AuthorizationError> {
    let key = PreparedVerifyingKey::<false>::ref_from_bytes(prepared)
        .map_err(|_| AuthorizationError::InvalidPublicKey)?;
    let signature = RuntimeSignature::ref_from_bytes(signature)
        .map_err(|_| AuthorizationError::InvalidProof)?;
    key.verify(message, signature).map_err(|_| AuthorizationError::InvalidProof)
}

const ROTATION_DOMAIN: &[u8] = b"counterflow.rotate";
const ROTATION_LEN: usize = ROTATION_DOMAIN.len() + 1 + 5 * 32 + 3 * 8;

/// A voluntary credential change, with its own domain and no asset-moving fields.
pub struct RotationIntent {
    pub deployment: Id,
    pub program: Id,
    pub owner: Id,
    pub profile: Id,
    pub candidate: Id,
    pub epoch: u64,
    pub nonce: u64,
    pub expiry_slot: u64,
}

impl RotationIntent {
    pub fn signing_bytes(&self) -> [u8; ROTATION_LEN] {
        let mut bytes = [0; ROTATION_LEN];
        bytes[..ROTATION_DOMAIN.len()].copy_from_slice(ROTATION_DOMAIN);
        bytes[ROTATION_DOMAIN.len()] = SCHEMA;
        let (ids, terms) = bytes[ROTATION_DOMAIN.len() + 1..].split_at_mut(5 * 32);
        for (field, value) in ids.chunks_exact_mut(32).zip([
            self.deployment, self.program, self.owner, self.profile, self.candidate,
        ]) {
            field.copy_from_slice(&value);
        }
        for (field, value) in terms.chunks_exact_mut(8).zip([self.epoch, self.nonce, self.expiry_slot]) {
            field.copy_from_slice(&value.to_le_bytes());
        }
        bytes
    }

    /// Callers authenticate the prepared key account and enforce signer, slot and sequence.
    pub fn verify(&self, prepared: &[u8], proof: &[u8]) -> Result<(), AuthorizationError> {
        verify_prepared_bytes(prepared, &self.signing_bytes(), proof)
    }
}

const EPOCH_DOMAIN: &[u8] = b"counterflow.epoch";
/// start, end, quote, base (u64 LE) followed by the holder root and the source digest.
pub const EPOCH_TERMS: usize = 4 * 8 + 2 * 32;
const EPOCH_LEN: usize = EPOCH_DOMAIN.len() + 1 + 5 * 32 + 4 + EPOCH_TERMS;

/// A holder-reward publication. The publisher's ML-DSA key signs the exact market, period,
/// amounts and roots, so a forged classical (Ed25519) publisher signature cannot publish.
pub struct EpochIntent<'a> {
    pub deployment: Id,
    pub program: Id,
    pub publisher: Id,
    pub profile: Id,
    pub market: Id,
    pub key_epoch: u32,
    pub terms: &'a [u8; EPOCH_TERMS],
}

impl EpochIntent<'_> {
    pub fn signing_bytes(&self) -> [u8; EPOCH_LEN] {
        let mut bytes = [0; EPOCH_LEN];
        bytes[..EPOCH_DOMAIN.len()].copy_from_slice(EPOCH_DOMAIN);
        bytes[EPOCH_DOMAIN.len()] = SCHEMA;
        let rest = &mut bytes[EPOCH_DOMAIN.len() + 1..];
        let (ids, rest) = rest.split_at_mut(5 * 32);
        for (field, value) in ids.chunks_exact_mut(32).zip([
            self.deployment, self.program, self.publisher, self.profile, self.market,
        ]) {
            field.copy_from_slice(&value);
        }
        rest[..4].copy_from_slice(&self.key_epoch.to_le_bytes());
        rest[4..].copy_from_slice(self.terms);
        bytes
    }

    /// Callers authenticate the publisher's active profile and its prepared key.
    pub fn verify(&self, prepared: &[u8], proof: &[u8]) -> Result<(), AuthorizationError> {
        verify_prepared_bytes(prepared, &self.signing_bytes(), proof)
    }
}

const ATTEST_DOMAIN: &[u8] = b"counterflow.attest";
const ATTEST_LEN: usize = ATTEST_DOMAIN.len() + 1 + 6 * 32 + 4;

/// A creator's post-quantum attestation of a launch. Launching needs only the creator's
/// Ed25519 signature, so a quantum attacker could launch in a creator's name. It could not
/// produce this ML-DSA proof, which is what interfaces show as a verified creator.
pub struct AttestIntent {
    pub deployment: Id,
    pub program: Id,
    pub creator: Id,
    pub profile: Id,
    pub market: Id,
    pub mint: Id,
    pub key_epoch: u32,
}

impl AttestIntent {
    pub fn signing_bytes(&self) -> [u8; ATTEST_LEN] {
        let mut bytes = [0; ATTEST_LEN];
        bytes[..ATTEST_DOMAIN.len()].copy_from_slice(ATTEST_DOMAIN);
        bytes[ATTEST_DOMAIN.len()] = SCHEMA;
        let rest = &mut bytes[ATTEST_DOMAIN.len() + 1..];
        let (ids, rest) = rest.split_at_mut(6 * 32);
        for (field, value) in ids.chunks_exact_mut(32).zip([
            self.deployment, self.program, self.creator, self.profile, self.market, self.mint,
        ]) {
            field.copy_from_slice(&value);
        }
        rest.copy_from_slice(&self.key_epoch.to_le_bytes());
        bytes
    }

    pub fn verify(&self, prepared: &[u8], proof: &[u8]) -> Result<(), AuthorizationError> {
        verify_prepared_bytes(prepared, &self.signing_bytes(), proof)
    }
}

const UPGRADE_DOMAIN: &[u8] = b"counterflow.upgrade";
const UPGRADE_LEN: usize = UPGRADE_DOMAIN.len() + 2 + 7 * 32 + 4 + 8;

#[repr(u8)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum UpgradeAction {
    /// Replace a Counterflow program with one exact buffer after the timelock.
    Upgrade = 1,
    /// Withdraw a pending proposal.
    Cancel = 2,
    /// Remove the upgrade authority after the timelock (the program becomes immutable).
    Finalize = 3,
}

/// Program governance. The governor's ML-DSA key signs the action, the target program, the
/// buffer and the SHA-256 of its full account data, so a forged Ed25519 governor signature
/// cannot propose, cancel or redirect an upgrade. The profile nonce makes each proof single-use.
pub struct UpgradeIntent {
    pub action: UpgradeAction,
    pub deployment: Id,
    pub program: Id,
    pub governor: Id,
    pub profile: Id,
    pub target: Id,
    pub buffer: Id,
    pub buffer_hash: Id,
    pub key_epoch: u32,
    pub nonce: u64,
}

impl UpgradeIntent {
    pub fn signing_bytes(&self) -> [u8; UPGRADE_LEN] {
        let mut bytes = [0; UPGRADE_LEN];
        bytes[..UPGRADE_DOMAIN.len()].copy_from_slice(UPGRADE_DOMAIN);
        bytes[UPGRADE_DOMAIN.len()] = SCHEMA;
        bytes[UPGRADE_DOMAIN.len() + 1] = self.action as u8;
        let rest = &mut bytes[UPGRADE_DOMAIN.len() + 2..];
        let (ids, rest) = rest.split_at_mut(7 * 32);
        for (field, value) in ids.chunks_exact_mut(32).zip([
            self.deployment, self.program, self.governor, self.profile, self.target, self.buffer, self.buffer_hash,
        ]) {
            field.copy_from_slice(&value);
        }
        rest[..4].copy_from_slice(&self.key_epoch.to_le_bytes());
        rest[4..].copy_from_slice(&self.nonce.to_le_bytes());
        bytes
    }

    /// Callers authenticate the governor's active profile and its prepared key.
    pub fn verify(&self, prepared: &[u8], proof: &[u8]) -> Result<(), AuthorizationError> {
        verify_prepared_bytes(prepared, &self.signing_bytes(), proof)
    }
}

const RECOVERY_DOMAIN: &[u8] = b"counterflow.recovery";
const RECOVERY_LEN: usize = RECOVERY_DOMAIN.len() + 2 + 7 * 32 + 6 * 8;

#[repr(u8)]
#[derive(Clone, Copy)]
pub enum RecoveryAction {
    Configure = 1,
    Request = 2,
    Finish = 3,
    Veto = 4,
}

/// The operation tag and recovery state bind each proof to one transition.
pub struct RecoveryIntent {
    pub action: RecoveryAction,
    pub deployment: Id,
    pub program: Id,
    pub owner: Id,
    pub profile: Id,
    pub policy: Id,
    pub backup: Id,
    pub candidate: Id,
    pub epoch: u64,
    pub revision: u64,
    pub sequence: u64,
    pub approval_expiry: u64,
    pub request_expiry: u64,
    pub eligible_at: u64,
}

impl RecoveryIntent {
    pub fn signing_bytes(&self) -> [u8; RECOVERY_LEN] {
        let mut bytes = [0; RECOVERY_LEN];
        bytes[..RECOVERY_DOMAIN.len()].copy_from_slice(RECOVERY_DOMAIN);
        let fields = &mut bytes[RECOVERY_DOMAIN.len()..];
        fields[..2].copy_from_slice(&[SCHEMA, self.action as u8]);
        let (ids, terms) = fields[2..].split_at_mut(7 * 32);
        for (field, value) in ids.chunks_exact_mut(32).zip([
            self.deployment, self.program, self.owner, self.profile, self.policy, self.backup,
            self.candidate,
        ]) {
            field.copy_from_slice(&value);
        }
        for (field, value) in terms.chunks_exact_mut(8).zip([
            self.epoch, self.revision, self.sequence, self.approval_expiry, self.request_expiry,
            self.eligible_at,
        ]) {
            field.copy_from_slice(&value.to_le_bytes());
        }
        bytes
    }

    pub fn verify(&self, prepared: &[u8], proof: &[u8]) -> Result<(), AuthorizationError> {
        verify_prepared_bytes(prepared, &self.signing_bytes(), proof)
    }
}
