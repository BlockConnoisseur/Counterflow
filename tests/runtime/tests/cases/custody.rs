//! Opt-in protected custody for a hook-free token (CF-32): deposits need only the wallet, withdrawals
//! need the profile's ML-DSA-44 intent, the wallet key alone cannot touch custody balances, and
//! mints whose issuer could reach custody balances are refused.
use super::*;
use solana_program::program_pack::Pack;

const ASSOCIATED_TOKEN: Pubkey = solana_program::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SPL_TOKEN: Pubkey = spl_token_interface::ID;
const MINTED: u64 = 1_000_000_000;

fn ata(owner: &Pubkey, mint: &Pubkey, program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[owner.as_ref(), program.as_ref(), mint.as_ref()], &ASSOCIATED_TOKEN).0
}

fn create_ata(payer: Pubkey, owner: Pubkey, mint: Pubkey, program: Pubkey) -> Instruction {
    Instruction::new_with_bytes(ASSOCIATED_TOKEN, &[1], vec![signer(payer), rw(ata(&owner, &mint, &program)), ro(owner), ro(mint), ro(SYSTEM), ro(program)])
}

fn movement(f: &Fixture, mint: Pubkey, program: Pubkey, tag: &[u8; 8], amount: u64) -> Instruction {
    Instruction::new_with_bytes(VAULT_ID, &[tag.as_slice(), &amount.to_le_bytes()].concat(), vec![
        signer(f.user), ro(f.profile), ro(mint), rw(ata(&f.user, &mint, &program)), rw(ata(&f.profile, &mint, &program)),
        ro(program), ro(SYSTEM), ro(ASSOCIATED_TOKEN)])
}

fn intent(f: &Fixture, mint: Pubkey, program: Pubkey, amount: u64, nonce: u64) -> Context {
    Context { operation: Operation::Withdraw, deployment: DEPLOYMENT, program: VAULT_ID.to_bytes(),
        owner: f.user.to_bytes(), profile: f.profile.to_bytes(), source: ata(&f.profile, &mint, &program).to_bytes(),
        destination: ata(&f.user, &mint, &program).to_bytes(), input_mint: mint.to_bytes(), output_mint: mint.to_bytes(),
        market: mint.to_bytes(), epoch: 0, nonce, expiry_slot: 100, max_input: amount, min_output: amount, max_fee: 0 }
}

fn withdrawal(f: &Fixture, mint: Pubkey, program: Pubkey, context: Context, proof: &[u8]) -> Instruction {
    let mut instruction = movement(f, mint, program, b"CFCWDR01", context.max_input);
    instruction.data.extend_from_slice(&context.nonce.to_le_bytes());
    instruction.data.extend_from_slice(&context.expiry_slot.to_le_bytes());
    instruction.data.extend_from_slice(proof);
    instruction.accounts[1] = rw(f.profile);
    instruction
}

/// Mollusk needs every named account; ones the test never created exist empty.
fn with_named(instruction: &Instruction, accounts: &[(Pubkey, Account)]) -> Vec<(Pubkey, Account)> {
    let mut all = accounts.to_vec();
    for meta in &instruction.accounts {
        if !all.iter().any(|(key, _)| *key == meta.pubkey) { all.push((meta.pubkey, Account::default())); }
    }
    all
}

fn refused(mollusk: &Mollusk, instruction: &Instruction, accounts: &[(Pubkey, Account)]) {
    let accounts = &with_named(instruction, accounts);
    let result = mollusk.process_instruction(instruction, accounts);
    assert!(result.program_result.is_err(), "expected refusal: {:?}", instruction.data.get(..8));
    for (key, before) in accounts { assert_eq!(value(&result.resulting_accounts, *key), before, "rollback {key}"); }
}

fn amount_of(accounts: &[(Pubkey, Account)], key: Pubkey) -> u64 { balance(accounts, key) }

/// A mint owned by `program`, initialized with the given extensions first.
fn new_mint(mollusk: &Mollusk, accounts: &mut Vec<(Pubkey, Account)>, program: Pubkey, authority: Pubkey,
    freeze: Option<Pubkey>, extensions: &[ExtensionType], init: &[solana_program::instruction::Instruction]) -> Pubkey {
    let mint = Pubkey::new_unique();
    let len = if program == SPL_TOKEN { spl_token_interface::state::Mint::LEN } else { ExtensionType::try_calculate_account_len::<Mint>(extensions).unwrap() };
    accounts.push((mint, Account { lamports: mollusk.sysvars().rent.minimum_balance(len), data: vec![0; len], owner: program, ..Account::default() }));
    for step in init { let mut step = step.clone(); step.accounts[0].pubkey = mint; checked(mollusk, &ix(step), accounts); }
    let init_mint = if program == SPL_TOKEN { spl_token_interface::instruction::initialize_mint2(&program, &mint, &authority, freeze.as_ref(), DECIMALS).unwrap() }
        else { initialize_mint2(&program, &mint, &authority, freeze.as_ref(), DECIMALS).unwrap() };
    checked(mollusk, &ix(init_mint), accounts);
    mint
}

#[test]
fn custody_deposits_freely_withdraws_only_with_pq_and_refuses_issuer_controlled_mints() {
    let mut mollusk = runtime();
    mollusk_svm_programs_token::token::add_program(&mut mollusk);
    mollusk_svm_programs_token::associated_token::add_program(&mut mollusk);
    let f = Fixture::new();
    let mut accounts = vec![
        (f.user, Account { lamports: 10_000_000_000, ..Account::default() }),
        (f.profile, Account::default()),
        mollusk_svm::program::keyed_account_for_system_program(),
        fixture_program(VAULT_ID), fixture_program(TOKEN), fixture_program(SPL_TOKEN), fixture_program(ASSOCIATED_TOKEN),
    ];
    let legacy = new_mint(&mollusk, &mut accounts, SPL_TOKEN, f.user, None, &[], &[]);
    let modern = new_mint(&mollusk, &mut accounts, TOKEN, f.user, None, &[], &[]);
    for (mint, program) in [(legacy, SPL_TOKEN), (modern, TOKEN)] {
        accounts.extend([(ata(&f.user, &mint, &program), Account::default()), (ata(&f.profile, &mint, &program), Account::default())]);
        checked(&mollusk, &create_ata(f.user, f.user, mint, program), &mut accounts);
        let wallet = ata(&f.user, &mint, &program);
        let mint_to = if program == SPL_TOKEN { spl_token_interface::instruction::mint_to_checked(&program, &mint, &wallet, &f.user, &[], MINTED, DECIMALS).unwrap() }
            else { mint_to_checked(&program, &mint, &wallet, &f.user, &[], MINTED, DECIMALS).unwrap() };
        checked(&mollusk, &ix(mint_to), &mut accounts);
    }
    // No deposits into a profile whose key was never activated.
    refused(&mollusk, &movement(&f, legacy, SPL_TOKEN, b"CFCDEP01", 1), &accounts);
    let pq = enroll_fixture(&mollusk, &mut accounts, &f).key;

    for (mint, program) in [(legacy, SPL_TOKEN), (modern, TOKEN)] {
        let wallet = ata(&f.user, &mint, &program);
        let held = ata(&f.profile, &mint, &program);
        let deposit = movement(&f, mint, program, b"CFCDEP01", 400);
        let mut no_signer = deposit.clone(); no_signer.accounts[0] = rw(f.user);
        let mut wrong_program = deposit.clone(); wrong_program.accounts[5] = ro(if program == TOKEN { SPL_TOKEN } else { TOKEN });
        let mut swapped = deposit.clone(); swapped.accounts.swap(3, 4);
        for bad in [no_signer, wrong_program, swapped, movement(&f, mint, program, b"CFCDEP01", 0),
            movement(&f, mint, program, b"CFCDEP01", MINTED + 1)] { refused(&mollusk, &bad, &accounts); }
        let profile_before = value(&accounts, f.profile).data.clone();
        checked(&mollusk, &deposit, &mut accounts);
        assert_eq!((amount_of(&accounts, wallet), amount_of(&accounts, held)), (MINTED - 400, 400));
        assert_eq!(value(&accounts, f.profile).data, profile_before, "deposits never touch the nonce");

        // The wallet key alone cannot move, burn, delegate or reassign custody balances.
        let attacks = if program == SPL_TOKEN { vec![
            spl_token_interface::instruction::transfer_checked(&program, &held, &mint, &wallet, &f.user, &[], 1, DECIMALS).unwrap(),
            spl_token_interface::instruction::burn_checked(&program, &held, &mint, &f.user, &[], 1, DECIMALS).unwrap(),
            spl_token_interface::instruction::approve_checked(&program, &held, &mint, &f.user, &f.user, &[], 1, DECIMALS).unwrap(),
            spl_token_interface::instruction::set_authority(&program, &held, Some(&f.user), spl_token_interface::instruction::AuthorityType::AccountOwner, &f.user, &[]).unwrap(),
        ] } else { vec![
            transfer_checked(&program, &held, &mint, &wallet, &f.user, &[], 1, DECIMALS).unwrap(),
            burn_checked(&program, &held, &mint, &f.user, &[], 1, DECIMALS).unwrap(),
            approve_checked(&program, &held, &mint, &f.user, &f.user, &[], 1, DECIMALS).unwrap(),
            set_authority(&program, &held, Some(&f.user), AuthorityType::AccountOwner, &f.user, &[]).unwrap(),
        ] };
        for attack in attacks { refused(&mollusk, &ix(attack), &accounts); }

        let nonce = u64::from_le_bytes(value(&accounts, f.profile).data[72..80].try_into().unwrap());
        let good = intent(&f, mint, program, 150, nonce);
        let sign = |context: Context| { let proof: Signature<MlDsa44> = pq.sign(&context.signing_bytes()); withdrawal(&f, mint, program, context, &proof.encode()) };
        let withdraw = sign(good);
        let mut altered_amount = withdraw.clone(); altered_amount.data[8] ^= 1;
        let mut readonly_profile = withdraw.clone(); readonly_profile.accounts[1] = ro(f.profile);
        let mut wallet_only = withdraw.clone(); wallet_only.accounts[0] = rw(f.user);
        for bad in [withdrawal(&f, mint, program, good, &[0; 2420]), altered_amount, readonly_profile, wallet_only,
            sign(Context { market: [0; 32], ..good }), sign(Context { operation: Operation::Transfer, ..good }),
            sign(Context { nonce: nonce + 1, ..good }), sign(Context { expiry_slot: 10, ..good }),
            sign(intent(&f, mint, program, 401, nonce))] { refused(&mollusk, &bad, &accounts); }
        checked(&mollusk, &withdraw, &mut accounts);
        assert_eq!((amount_of(&accounts, wallet), amount_of(&accounts, held)), (MINTED - 250, 250));
        assert_eq!(value(&accounts, f.profile).data[72..80], (nonce + 1).to_le_bytes());
        refused(&mollusk, &withdraw, &accounts);
    }

    // Issuer-controlled mints are refused before any tokens move.
    let delegate = Pubkey::new_unique();
    let frozen = new_mint(&mollusk, &mut accounts, SPL_TOKEN, f.user, Some(f.user), &[], &[]);
    let permanent = new_mint(&mollusk, &mut accounts, TOKEN, f.user, None, &[ExtensionType::PermanentDelegate],
        &[spl_token_2022_interface::instruction::initialize_permanent_delegate(&TOKEN, &Pubkey::default(), &delegate).unwrap()]);
    let hooked = new_mint(&mollusk, &mut accounts, TOKEN, f.user, None, &[ExtensionType::TransferHook],
        &[instruction::initialize(&TOKEN, &Pubkey::default(), None, Some(HOOK_ID)).unwrap()]);
    for (mint, program) in [(frozen, SPL_TOKEN), (permanent, TOKEN), (hooked, TOKEN)] {
        accounts.extend([(ata(&f.user, &mint, &program), Account::default()), (ata(&f.profile, &mint, &program), Account::default())]);
        refused(&mollusk, &movement(&f, mint, program, b"CFCDEP01", 1), &accounts);
    }
}

const DAMM_V2: Pubkey = solana_program::pubkey!("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG");

/// A DAMM v2 `swap2` route from custody: the vault prefix, then the venue's 14 accounts.
fn protected_swap(f: &Fixture, input: (Pubkey, Pubkey), output: (Pubkey, Pubkey), pool: Pubkey, context: Context, proof: &[u8]) -> Instruction {
    let held_in = ata(&f.profile, &input.0, &input.1);
    let held_out = ata(&f.profile, &output.0, &output.1);
    let mut data = b"CFPSWP01".to_vec();
    for field in [context.max_input, context.min_output, context.nonce, context.expiry_slot] { data.extend_from_slice(&field.to_le_bytes()); }
    data.extend_from_slice(proof);
    let authority = Pubkey::find_program_address(&[b"pool_authority"], &DAMM_V2).0;
    let events = Pubkey::find_program_address(&[b"__event_authority"], &DAMM_V2).0;
    Instruction::new_with_bytes(VAULT_ID, &data, vec![
        signer(f.user), rw(f.profile), ro(input.0), ro(output.0), rw(held_in), rw(held_out), ro(input.1), ro(output.1), ro(SYSTEM), ro(ASSOCIATED_TOKEN),
        ro(authority), rw(pool), rw(held_in), rw(held_out), rw(Pubkey::new_unique()), rw(Pubkey::new_unique()), ro(input.0), ro(output.0),
        ro(f.profile), ro(input.1), ro(output.1), ro(DAMM_V2), ro(events), ro(DAMM_V2)])
}

#[test]
fn protected_swap_refuses_routes_the_intent_does_not_name() {
    let mut mollusk = runtime();
    mollusk_svm_programs_token::token::add_program(&mut mollusk);
    mollusk_svm_programs_token::associated_token::add_program(&mut mollusk);
    let f = Fixture::new();
    let mut accounts = vec![
        (f.user, Account { lamports: 10_000_000_000, ..Account::default() }), (f.profile, Account::default()),
        mollusk_svm::program::keyed_account_for_system_program(),
        fixture_program(VAULT_ID), fixture_program(TOKEN), fixture_program(SPL_TOKEN), fixture_program(ASSOCIATED_TOKEN), fixture_program(DAMM_V2),
    ];
    let quote = new_mint(&mollusk, &mut accounts, SPL_TOKEN, f.user, None, &[], &[]);
    let flagship = new_mint(&mollusk, &mut accounts, TOKEN, f.user, None, &[], &[]);
    let pq = enroll_fixture(&mollusk, &mut accounts, &f).key;
    for (mint, program) in [(quote, SPL_TOKEN), (flagship, TOKEN)] {
        accounts.extend([(ata(&f.user, &mint, &program), Account::default()), (ata(&f.profile, &mint, &program), Account::default())]);
        checked(&mollusk, &create_ata(f.user, f.user, mint, program), &mut accounts);
    }
    let wallet = ata(&f.user, &quote, &SPL_TOKEN);
    checked(&mollusk, &ix(spl_token_interface::instruction::mint_to_checked(&SPL_TOKEN, &quote, &wallet, &f.user, &[], MINTED, DECIMALS).unwrap()), &mut accounts);
    checked(&mollusk, &movement(&f, quote, SPL_TOKEN, b"CFCDEP01", 500), &mut accounts);
    let pool = Pubkey::new_unique();
    let held_in = ata(&f.profile, &quote, &SPL_TOKEN);
    let held_out = ata(&f.profile, &flagship, &TOKEN);
    let context = Context { operation: Operation::Swap, deployment: DEPLOYMENT, program: VAULT_ID.to_bytes(), owner: f.user.to_bytes(),
        profile: f.profile.to_bytes(), source: held_in.to_bytes(), destination: held_out.to_bytes(), input_mint: quote.to_bytes(),
        output_mint: flagship.to_bytes(), market: pool.to_bytes(), epoch: 0, nonce: 0, expiry_slot: 100, max_input: 200, min_output: 1, max_fee: 0 };
    let sign = |context: Context| { let proof: Signature<MlDsa44> = pq.sign(&context.signing_bytes()); proof.encode().to_vec() };
    let route = |context: Context| protected_swap(&f, (quote, SPL_TOKEN), (flagship, TOKEN), pool, context, &sign(context));
    let good = route(context);
    let stranger = Pubkey::new_unique();
    let edit = |index: usize, meta: AccountMeta| { let mut bad = good.clone(); bad.accounts[index] = meta; bad };
    let mut unknown_venue = good.clone(); let last = unknown_venue.accounts.len() - 1;
    unknown_venue.accounts[last] = ro(stranger); unknown_venue.accounts[last - 2] = ro(stranger);
    let mut extra_account = good.clone(); extra_account.accounts.push(ro(stranger));
    let mut altered_minimum = good.clone(); altered_minimum.data[16] ^= 1;
    for bad in [
        unknown_venue, extra_account, altered_minimum,
        edit(18, ro(f.user)),                // the venue's signer must be the profile
        edit(21, rw(stranger)),              // no referral account
        edit(12, rw(wallet)),                // the venue's input must be the custody account the intent names
        edit(13, rw(stranger)),              // and so must its output
        edit(0, rw(f.user)),                 // wallet signature is required too
        edit(1, ro(f.profile)),              // the nonce must be able to advance
        route(Context { market: stranger.to_bytes(), ..context }),        // signed for another pool
        route(Context { operation: Operation::Withdraw, ..context }),     // signed for another operation
        protected_swap(&f, (quote, SPL_TOKEN), (flagship, TOKEN), pool, context, &[0; 2420]),
    ] { refused(&mollusk, &bad, &accounts); }
    for (case, index, meta) in [("payer", 18, ro(f.user)), ("referral", 21, rw(stranger)), ("input", 12, rw(wallet)), ("output", 13, rw(stranger))] {
        let bad = edit(index, meta);
        let result = mollusk.process_instruction(&bad, &with_named(&bad, &accounts)).program_result;
        assert!(format!("{result:?}").contains("Custom(142)"), "{case}: {result:?}");
    }
    // The correctly signed route gets past every vault check and fails only inside the venue,
    // which this harness does not load; the devnet rehearsal exercises the real pool.
    clear_logs(&mollusk);
    refused(&mollusk, &good, &accounts);
    assert!(has_failed_program_log(&mollusk, &DAMM_V2) || mollusk.logger.as_ref().unwrap().borrow().get_recorded_content().iter().any(|line| line.contains(&DAMM_V2.to_string())),
        "the vault reached the venue");
    assert_eq!(amount_of(&accounts, held_in), 500);
}

#[path = "pump_trading.rs"]
mod pump_trading;
