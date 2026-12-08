use counterflow_authorization::{Context, Operation, enrollment_bytes};
use counterflow_runtime_common::{
    ACTIVATE, ENROLL, HOOK_ID, INIT_HOOK, PERMIT_SEED, POLICY_SEED, PREPARE, PROFILE_SEED,
    TRANSFER, VAULT_ID,
};
use ml_dsa::{
    MlDsa44, Seed, Signature, SigningKey,
    signature::{Keypair, Signer},
};
use mollusk_svm::Mollusk;
use solana_account::Account;
use solana_instruction::{AccountMeta, Instruction};
use solana_message::{
    VersionedMessage,
    v1::{MAX_TRANSACTION_SIZE, Message, TransactionConfig},
};
use solana_program::pubkey::Pubkey;
use solana_system_interface::program::ID as SYSTEM;
use solana_transaction::versioned::VersionedTransaction;
use spl_token_2022_interface::{
    ID as TOKEN,
    extension::{ExtensionType, StateWithExtensions, transfer_hook::instruction},
    instruction::{
        AuthorityType, approve_checked, burn_checked, initialize_account3, initialize_immutable_owner, initialize_mint2,
        mint_to_checked, set_authority, transfer_checked,
    },
    state::{Account as TokenAccount, Mint},
};
use spl_transfer_hook_interface::get_extra_account_metas_address;

/// Hooked accounts carry ImmutableOwner, as associated Token-2022 accounts do; the vault requires it.
fn init_hooked(mollusk: &Mollusk, accounts: &mut Vec<(Pubkey, Account)>, account: &Pubkey, mint: &Pubkey, authority: &Pubkey) {
    checked(mollusk, &ix(initialize_immutable_owner(&TOKEN, account).unwrap()), accounts);
    checked(mollusk, &ix(initialize_account3(&TOKEN, account, mint, authority).unwrap()), accounts);
}

fn ix(legacy: solana_program::instruction::Instruction) -> Instruction {
    Instruction {
        program_id: legacy.program_id,
        accounts: legacy
            .accounts
            .into_iter()
            .map(|a| AccountMeta {
                pubkey: a.pubkey,
                is_signer: a.is_signer,
                is_writable: a.is_writable,
            })
            .collect(),
        data: legacy.data,
    }
}

fn ro(key: Pubkey) -> AccountMeta {
    AccountMeta::new_readonly(key, false)
}
fn rw(key: Pubkey) -> AccountMeta {
    AccountMeta::new(key, false)
}
fn signer(key: Pubkey) -> AccountMeta {
    AccountMeta::new(key, true)
}

const DEPLOYMENT: [u8; 32] = [37; 32];
const DECIMALS: u8 = 6;
const TEST_BALANCE: u64 = 5_000_000;
const AMOUNT: u64 = 750_000;

struct Fixture {
    user: Pubkey,
    profile: Pubkey,
    mint: Pubkey,
    source: Pubkey,
    held: Pubkey,
    recipient: Pubkey,
    extra: Pubkey,
    policy: Pubkey,
}

impl Fixture {
    fn new() -> Self {
        let user = Pubkey::new_unique();
        let mint = Pubkey::new_unique();
        let profile = Pubkey::find_program_address(&[PROFILE_SEED, user.as_ref()], &VAULT_ID).0;
        Self {
            user,
            profile,
            mint,
            source: Pubkey::new_unique(),
            held: Pubkey::new_unique(),
            recipient: Pubkey::new_unique(),
            extra: get_extra_account_metas_address(&mint, &HOOK_ID),
            policy: Pubkey::find_program_address(&[POLICY_SEED, mint.as_ref()], &HOOK_ID).0,
        }
    }

    fn permit(&self, source: Pubkey, destination: Pubkey) -> Pubkey {
        Pubkey::find_program_address(
            &[PERMIT_SEED, source.as_ref(), destination.as_ref()],
            &VAULT_ID,
        )
        .0
    }

    fn context(
        &self,
        operation: Operation,
        source: Pubkey,
        destination: Pubkey,
        nonce: u64,
    ) -> Context {
        Context {
            operation,
            deployment: DEPLOYMENT,
            program: VAULT_ID.to_bytes(),
            owner: self.user.to_bytes(),
            profile: self.profile.to_bytes(),
            source: source.to_bytes(),
            destination: destination.to_bytes(),
            input_mint: self.mint.to_bytes(),
            output_mint: self.mint.to_bytes(),
            market: [0; 32],
            epoch: 0,
            nonce,
            expiry_slot: 100,
            max_input: AMOUNT,
            min_output: AMOUNT,
            max_fee: 0,
        }
    }

    fn transfer(&self, context: Context, signature: &[u8], signer: AccountMeta) -> Instruction {
        let source = Pubkey::new_from_array(context.source);
        let destination = Pubkey::new_from_array(context.destination);
        let mut data = TRANSFER.to_vec();
        data.extend_from_slice(&context.max_input.to_le_bytes());
        data.extend_from_slice(&context.nonce.to_le_bytes());
        data.extend_from_slice(&context.expiry_slot.to_le_bytes());
        data.extend_from_slice(signature);
        Instruction::new_with_bytes(
            VAULT_ID,
            &data,
            vec![
                signer,
                rw(self.profile),
                rw(source),
                ro(self.mint),
                rw(destination),
                rw(self.permit(source, destination)),
                ro(self.extra),
                ro(self.policy),
                ro(HOOK_ID),
                ro(VAULT_ID),
                ro(TOKEN),
                ro(SYSTEM),
            ],
        )
    }
}

fn checked(
    mollusk: &Mollusk,
    instruction: &Instruction,
    accounts: &mut Vec<(Pubkey, Account)>,
) -> u64 {
    clear_logs(mollusk);
    let result = mollusk.process_instruction(instruction, accounts);
    assert!(
        result.program_result.is_ok(),
        "program {:?}, tag {:?}, {} CU: {:?}\n{:?}",
        instruction.program_id,
        instruction.data.get(..8),
        result.compute_units_consumed,
        result.program_result,
        mollusk
            .logger
            .as_ref()
            .map(|log| log.borrow().get_recorded_content().to_vec())
    );
    for (key, value) in result.resulting_accounts {
        let entry = accounts.iter_mut().find(|(candidate, _)| *candidate == key);
        if let Some(entry) = entry {
            entry.1 = value;
        } else {
            accounts.push((key, value));
        }
    }
    result.compute_units_consumed
}

fn clear_logs(mollusk: &Mollusk) {
    if let Some(log) = &mollusk.logger {
        *log.borrow_mut() = Default::default();
    }
}

fn has_failed_program_log(mollusk: &Mollusk, program: &Pubkey) -> bool {
    let expected = format!("Program {program} failed:");
    mollusk
        .logger
        .as_ref()
        .unwrap()
        .borrow()
        .get_recorded_content()
        .iter()
        .any(|message| message.starts_with(&expected))
}

fn measure_size(payer: &Pubkey, instruction: &Instruction) -> usize {
    let config = TransactionConfig::empty()
        .with_compute_unit_limit(1_400_000)
        .with_loaded_accounts_data_size_limit(1_000_000)
        .with_heap_size(256 * 1024);
    let message = Message::try_compile_with_config(
        payer,
        std::slice::from_ref(instruction),
        [8u8; 32].into(),
        config,
    )
    .expect("fixture compiles to v1");
    let tx = VersionedTransaction {
        signatures: vec![Default::default(); usize::from(message.header.num_required_signatures)],
        message: VersionedMessage::V1(message),
    };
    let bytes = wincode::serialize(&tx).expect("v1 packet serializes");
    assert!(
        bytes.len() <= MAX_TRANSACTION_SIZE,
        "v1 packet: {} bytes",
        bytes.len()
    );
    let parsed: VersionedTransaction = wincode::deserialize(&bytes).expect("v1 packet decodes");
    assert_eq!(parsed, tx);
    bytes.len()
}

fn value(accounts: &[(Pubkey, Account)], key: Pubkey) -> &Account {
    &accounts
        .iter()
        .find(|(id, _)| *id == key)
        .expect("missing account")
        .1
}

fn balance(accounts: &[(Pubkey, Account)], key: Pubkey) -> u64 {
    StateWithExtensions::<TokenAccount>::unpack(&value(accounts, key).data)
        .unwrap()
        .base
        .amount
}

fn fixture_program(id: Pubkey) -> (Pubkey, Account) {
    // Mollusk loads the actual program from its cache. The account describes its program identity.
    (
        id,
        Account {
            lamports: 1,
            owner: solana_program::bpf_loader::ID,
            executable: true,
            ..Account::default()
        },
    )
}

fn runtime() -> Mollusk {
    let mut mollusk = Mollusk::default();
    mollusk.logger = Some(solana_svm_log_collector::LogCollector::new_ref());
    mollusk.sysvars_mut().clock.slot = 10;
    let mut budget = *mollusk.compute_budget();
    budget.compute_unit_limit = 1_400_000;
    budget.heap_size = 256 * 1024;
    mollusk.set_compute_budget(budget);
    mollusk.add_program(&VAULT_ID, "counterflow_vault");
    mollusk.add_program(&HOOK_ID, "counterflow_transfer_hook");
    mollusk_svm_programs_token_2022::add_program(&mut mollusk);

    mollusk
}

struct Enrollment {
    key: SigningKey<MlDsa44>,
    compute: [u64; 6],
    bytes: [usize; 3],
}

fn enroll_fixture(
    mollusk: &Mollusk,
    accounts: &mut Vec<(Pubkey, Account)>,
    f: &Fixture,
) -> Enrollment {
    let pq = SigningKey::<MlDsa44>::from_seed(&Seed::from([91; 32]));
    let pk = pq.verifying_key().encode();
    let msg = enrollment_bytes(
        &DEPLOYMENT,
        &VAULT_ID.to_bytes(),
        &f.user.to_bytes(),
        &f.profile.to_bytes(),
        pk.as_ref(),
    );
    let pop: Signature<MlDsa44> = pq.sign(&msg);
    let init = Instruction::new_with_bytes(
        VAULT_ID,
        &[ENROLL.as_slice(), DEPLOYMENT.as_slice(), pk.as_slice()].concat(),
        vec![signer(f.user), rw(f.profile), ro(SYSTEM)],
    );
    let activation = Instruction::new_with_bytes(
        VAULT_ID,
        &[ACTIVATE.as_slice(), pop.encode().as_slice()].concat(),
        vec![signer(f.user), rw(f.profile)],
    );
    let enrollment_cu = checked(mollusk, &init, accounts);
    assert!(
        mollusk
            .process_instruction(&activation, &accounts)
            .program_result
            .is_err()
    );
    let prep = Instruction::new_with_bytes(
        VAULT_ID,
        PREPARE,
        vec![signer(f.user), rw(f.profile), ro(SYSTEM)],
    );
    let preparation_cu: Vec<u64> = (0..4).map(|_| checked(mollusk, &prep, accounts)).collect();
    let mut bad_activation = activation.clone();
    bad_activation.data[8] ^= 2;
    assert!(
        mollusk
            .process_instruction(&bad_activation, &accounts)
            .program_result
            .is_err()
    );
    let activation_cu = checked(mollusk, &activation, accounts);
    assert!(
        mollusk
            .process_instruction(&activation, &accounts)
            .program_result
            .is_err()
    );

    Enrollment {
        key: pq,
        compute: [
            enrollment_cu,
            preparation_cu[0],
            preparation_cu[1],
            preparation_cu[2],
            preparation_cu[3],
            activation_cu,
        ],
        bytes: [
            measure_size(&f.user, &init),
            measure_size(&f.user, &prep),
            measure_size(&f.user, &activation),
        ],
    }
}

#[test]
fn protected_transfer_uses_the_real_hook_and_rejects_wallet_only_altered_and_replayed_intents() {
    let mollusk = runtime();
    let f = Fixture::new();
    let token_account_len = ExtensionType::try_calculate_account_len::<TokenAccount>(&[
        ExtensionType::TransferHookAccount,
        ExtensionType::ImmutableOwner,
    ])
    .unwrap();
    let mint_len =
        ExtensionType::try_calculate_account_len::<Mint>(&[ExtensionType::TransferHook]).unwrap();
    let rent = &mollusk.sysvars().rent;
    let mut accounts = vec![
        (
            f.user,
            Account {
                lamports: 10_000_000_000,
                ..Account::default()
            },
        ),
        (f.profile, Account::default()),
        (f.extra, Account::default()),
        (f.policy, Account::default()),
        (f.permit(f.source, f.held), Account::default()),
        (f.permit(f.held, f.recipient), Account::default()),
        (f.permit(f.held, f.source), Account::default()),
        (
            f.mint,
            Account {
                lamports: rent.minimum_balance(mint_len),
                data: vec![0; mint_len],
                owner: TOKEN,
                ..Account::default()
            },
        ),
    ];
    accounts.extend([f.source, f.held, f.recipient].map(|key| {
        (
            key,
            Account {
                lamports: rent.minimum_balance(token_account_len),
                data: vec![0; token_account_len],
                owner: TOKEN,
                ..Account::default()
            },
        )
    }));
    accounts.extend([
        mollusk_svm::program::keyed_account_for_system_program(),
        fixture_program(HOOK_ID),
        fixture_program(VAULT_ID),
        fixture_program(TOKEN),
    ]);

    checked(
        &mollusk,
        &ix(instruction::initialize(&TOKEN, &f.mint, None, Some(HOOK_ID)).unwrap()),
        &mut accounts,
    );
    checked(
        &mollusk,
        &ix(initialize_mint2(&TOKEN, &f.mint, &f.user, None, DECIMALS).unwrap()),
        &mut accounts,
    );
    checked(
        &mollusk,
        &Instruction::new_with_bytes(
            HOOK_ID,
            INIT_HOOK,
            vec![
                signer(f.user),
                ro(f.mint),
                rw(f.extra),
                rw(f.policy),
                ro(VAULT_ID),
                ro(SYSTEM),
            ],
        ),
        &mut accounts,
    );
    for (account, authority) in [
        (f.source, f.user),
        (f.held, f.profile),
        (f.recipient, f.user),
    ] {
        init_hooked(&mollusk, &mut accounts, &account, &f.mint, &authority);
    }
    checked(
        &mollusk,
        &ix(mint_to_checked(
            &TOKEN,
            &f.mint,
            &f.source,
            &f.user,
            &[],
            TEST_BALANCE,
            DECIMALS,
        )
        .unwrap()),
        &mut accounts,
    );

    let enrollment = enroll_fixture(&mollusk, &mut accounts, &f);
    let pq = enrollment.key;

    let deposit_context = f.context(Operation::Transfer, f.source, f.held, 0);
    let deposit_proof: Signature<MlDsa44> = pq.sign(&deposit_context.signing_bytes());
    let deposit = f.transfer(deposit_context, &deposit_proof.encode(), signer(f.user));

    let mut direct = ix(transfer_checked(
        &TOKEN,
        &f.source,
        &f.mint,
        &f.held,
        &f.user,
        &[],
        AMOUNT,
        DECIMALS,
    )
    .unwrap());
    direct.accounts.extend([
        ro(f.policy),
        ro(VAULT_ID),
        ro(f.permit(f.source, f.held)),
        ro(f.extra),
        ro(HOOK_ID),
    ]);
    clear_logs(&mollusk);
    let bypass = mollusk.process_instruction(&direct, &accounts);
    assert!(bypass.program_result.is_err());
    assert!(
        has_failed_program_log(&mollusk, &HOOK_ID),
        "direct transfer must fail in the hook"
    );
    let wallet_only = f.transfer(deposit_context, &[0; 2420], signer(f.user));
    assert!(
        !mollusk
            .process_instruction(&wallet_only, &accounts)
            .program_result
            .is_ok()
    );

    let deposit_cu = checked(&mollusk, &deposit, &mut accounts);
    assert_eq!(balance(&accounts, f.source), TEST_BALANCE - AMOUNT);
    assert_eq!(balance(&accounts, f.held), AMOUNT);
    for bypass in [
        approve_checked(
            &TOKEN,
            &f.held,
            &f.mint,
            &f.user,
            &f.user,
            &[],
            AMOUNT,
            DECIMALS,
        )
        .unwrap(),
        burn_checked(&TOKEN, &f.held, &f.mint, &f.user, &[], AMOUNT, DECIMALS).unwrap(),
        set_authority(
            &TOKEN,
            &f.held,
            Some(&f.user),
            AuthorityType::AccountOwner,
            &f.user,
            &[],
        )
        .unwrap(),
    ] {
        assert!(
            mollusk
                .process_instruction(&ix(bypass), &accounts)
                .program_result
                .is_err()
        );
    }
    assert!(
        value(&accounts, f.permit(f.source, f.held))
            .data
            .iter()
            .all(|byte| *byte == 0)
    );
    assert!(
        !mollusk
            .process_instruction(&deposit, &accounts)
            .program_result
            .is_ok()
    );

    let withdrawal_context = f.context(Operation::Withdraw, f.held, f.recipient, 1);
    let withdrawal_proof: Signature<MlDsa44> = pq.sign(&withdrawal_context.signing_bytes());
    let changed = Context {
        destination: f.source.to_bytes(),
        ..withdrawal_context
    };
    let altered = f.transfer(changed, &withdrawal_proof.encode(), signer(f.user));
    assert!(
        !mollusk
            .process_instruction(&altered, &accounts)
            .program_result
            .is_ok()
    );
    let missing_signer = f.transfer(withdrawal_context, &withdrawal_proof.encode(), rw(f.user));
    assert!(
        !mollusk
            .process_instruction(&missing_signer, &accounts)
            .program_result
            .is_ok()
    );
    let oversized = Context {
        max_input: AMOUNT + 1,
        min_output: AMOUNT + 1,
        ..withdrawal_context
    };
    let oversized_proof: Signature<MlDsa44> = pq.sign(&oversized.signing_bytes());
    let insufficient = f.transfer(oversized, &oversized_proof.encode(), signer(f.user));
    clear_logs(&mollusk);
    let failed = mollusk.process_instruction(&insufficient, &accounts);
    assert!(failed.program_result.is_err());
    assert!(
        has_failed_program_log(&mollusk, &TOKEN),
        "insufficient balance must fail in Token-2022"
    );
    let permit_id = f.permit(f.held, f.recipient);
    let rolled_back = failed.resulting_accounts;
    assert!(value(&rolled_back, permit_id).data.is_empty());
    assert_eq!(
        value(&rolled_back, permit_id).lamports,
        value(&accounts, permit_id).lamports
    );
    assert_eq!(balance(&rolled_back, f.held), AMOUNT);
    assert_eq!(
        value(&rolled_back, f.profile).data[72..80],
        1u64.to_le_bytes()
    );

    // A destination without ImmutableOwner is refused: its classical owner key could reassign
    // the account, and its hooked balance, without any transfer reaching the hook.
    let mutable_owner = Pubkey::new_unique();
    let plain_len = ExtensionType::try_calculate_account_len::<TokenAccount>(&[ExtensionType::TransferHookAccount]).unwrap();
    accounts.extend([
        (mutable_owner, Account { lamports: mollusk.sysvars().rent.minimum_balance(plain_len), data: vec![0; plain_len], owner: TOKEN, ..Account::default() }),
        (f.permit(f.held, mutable_owner), Account::default()),
    ]);
    checked(&mollusk, &ix(initialize_account3(&TOKEN, &mutable_owner, &f.mint, &f.user).unwrap()), &mut accounts);
    let to_mutable = f.context(Operation::Withdraw, f.held, mutable_owner, 1);
    let to_mutable_proof: Signature<MlDsa44> = pq.sign(&to_mutable.signing_bytes());
    assert!(mollusk.process_instruction(&f.transfer(to_mutable, &to_mutable_proof.encode(), signer(f.user)), &accounts).program_result.is_err(),
        "a hooked destination without ImmutableOwner must be refused");

    let withdrawal = f.transfer(
        withdrawal_context,
        &withdrawal_proof.encode(),
        signer(f.user),
    );
    let withdrawal_cu = checked(&mollusk, &withdrawal, &mut accounts);
    assert_eq!(balance(&accounts, f.held), 0);
    assert_eq!(balance(&accounts, f.recipient), AMOUNT);
    assert!(
        value(&accounts, f.permit(f.held, f.recipient))
            .data
            .iter()
            .all(|byte| *byte == 0)
    );
    assert_eq!(
        u64::from_le_bytes(value(&accounts, f.profile).data[72..80].try_into().unwrap()),
        2
    );
    // Tokens only move to an owner with an active profile. A wallet that never enrolled could be
    // enrolled later by whoever holds its Ed25519 key, so a transfer to it is refused (136).
    let friend = Fixture::new();
    let friend_account = Pubkey::new_unique();
    accounts.extend([
        (friend.user, Account { lamports: 10_000_000_000, ..Account::default() }),
        (friend.profile, Account::default()),
        (friend_account, Account { lamports: mollusk.sysvars().rent.minimum_balance(token_account_len), data: vec![0; token_account_len], owner: TOKEN, ..Account::default() }),
        (f.permit(f.recipient, friend_account), Account::default()),
    ]);
    init_hooked(&mollusk, &mut accounts, &friend_account, &f.mint, &friend.user);
    let gift_context = f.context(Operation::Transfer, f.recipient, friend_account, 2);
    let gift_proof: Signature<MlDsa44> = pq.sign(&gift_context.signing_bytes());
    let gift = |recipient_profile: Option<Pubkey>| {
        let mut instruction = f.transfer(gift_context, &gift_proof.encode(), signer(f.user));
        instruction.accounts.extend(recipient_profile.map(ro));
        instruction
    };
    for (case, recipient_profile) in [
        ("no recipient profile", None),
        ("a profile that was never enrolled", Some(friend.profile)),
        ("the sender's own profile for another owner", Some(f.profile)),
    ] {
        let refused = mollusk.process_instruction(&gift(recipient_profile), &accounts).program_result;
        assert!(format!("{refused:?}").contains("Custom(136)"), "{case}: {refused:?}");
    }
    enroll_fixture(&mollusk, &mut accounts, &friend);
    let refused = mollusk.process_instruction(&gift(None), &accounts).program_result;
    assert!(format!("{refused:?}").contains("Custom(136)"), "an enrolled recipient still has to be shown: {refused:?}");
    checked(&mollusk, &gift(Some(friend.profile)), &mut accounts);
    assert_eq!(balance(&accounts, f.recipient), 0);
    assert_eq!(balance(&accounts, friend_account), AMOUNT);

    eprintln!(
        "local SVM compute units: initialize {}, preparation {:?}, activation {}, deposit {deposit_cu}, withdrawal {withdrawal_cu}",
        enrollment.compute[0],
        &enrollment.compute[1..5],
        enrollment.compute[5]
    );
    eprintln!(
        "Solana v1 wire bytes: initialize {}, prepare {}, activate {}, deposit {}, withdrawal {}",
        enrollment.bytes[0],
        enrollment.bytes[1],
        enrollment.bytes[2],
        measure_size(&f.user, &deposit),
        measure_size(&f.user, &withdrawal),
    );
}

#[path = "cases/native_market.rs"]
mod native_market;

#[path = "cases/custody.rs"]
mod custody;
