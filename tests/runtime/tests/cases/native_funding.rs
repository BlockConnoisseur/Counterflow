use super::*;
use solana_program::program_option::COption;
use spl_token_interface::instruction as quote;

fn wallet_ata(f: &MarketFixture, mint: Pubkey, token: Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[f.trader.user.as_ref(), token.as_ref(), mint.as_ref()], &ASSOCIATED_TOKEN).0
}

fn setup(f: &MarketFixture) -> Instruction {
    Instruction::new_with_bytes(VAULT_ID, b"CFATAS01", vec![signer(f.trader.user), ro(f.trader.profile), rw(f.market),
        ro(f.trader.mint), ro(f.quote_mint), rw(wallet_ata(f, f.trader.mint, TOKEN)), rw(wallet_ata(f, f.quote_mint, QUOTE_TOKEN)),
        rw(f.trader.held), rw(f.quote_user), ro(TOKEN), ro(QUOTE_TOKEN), ro(SYSTEM), ro(ASSOCIATED_TOKEN)])
}

fn deposit(f: &MarketFixture, amount: u64) -> Instruction {
    Instruction::new_with_bytes(VAULT_ID, &[b"CFQDEP01".as_slice(), &amount.to_le_bytes()].concat(),
        vec![signer(f.trader.user), ro(f.trader.profile), rw(f.market), ro(f.trader.mint), ro(f.quote_mint),
            rw(wallet_ata(f, f.quote_mint, QUOTE_TOKEN)), rw(f.quote_user), ro(TOKEN), ro(QUOTE_TOKEN)])
}

fn context(f: &MarketFixture, amount: u64, nonce: u64) -> Context {
    Context { operation: Operation::Withdraw, deployment: DEPLOYMENT, program: VAULT_ID.to_bytes(),
        owner: f.trader.user.to_bytes(), profile: f.trader.profile.to_bytes(), source: f.quote_user.to_bytes(),
        destination: wallet_ata(f, f.quote_mint, QUOTE_TOKEN).to_bytes(), input_mint: f.quote_mint.to_bytes(),
        output_mint: f.quote_mint.to_bytes(), market: f.market.to_bytes(), epoch: 0, nonce,
        expiry_slot: 100, max_input: amount, min_output: amount, max_fee: 0 }
}

fn withdrawal(f: &MarketFixture, intent: Context, proof: &[u8]) -> Instruction {
    let mut instruction = deposit(f, intent.max_input);
    instruction.data[..8].copy_from_slice(b"CFQWDR01");
    instruction.data.extend_from_slice(&intent.nonce.to_le_bytes());
    instruction.data.extend_from_slice(&intent.expiry_slot.to_le_bytes());
    instruction.data.extend_from_slice(proof);
    instruction.accounts[1] = rw(f.trader.profile);
    instruction
}

fn unchanged_failure(mollusk: &Mollusk, instruction: &Instruction, accounts: &[(Pubkey, Account)]) {
    let result = mollusk.process_instruction(instruction, accounts);
    assert!(result.program_result.is_err());
    for (key, before) in accounts { assert_eq!(value(&result.resulting_accounts, *key), before, "rollback {key}"); }
}

#[test]
fn native_quote_funding_creates_canonical_accounts_and_requires_pq_for_every_withdrawal() {
    let mut mollusk = runtime();
    mollusk_svm_programs_token::token::add_program(&mut mollusk);
    mollusk_svm_programs_token::associated_token::add_program(&mut mollusk);
    let f = MarketFixture::new();
    let mut accounts = f.setup(&mollusk);
    let wallet_base = wallet_ata(&f, f.trader.mint, TOKEN);
    let wallet_quote = wallet_ata(&f, f.quote_mint, QUOTE_TOKEN);
    accounts.extend([(wallet_base, Account::default()), (wallet_quote, Account::default()), fixture_program(ASSOCIATED_TOKEN)]);
    let prepare = setup(&f);
    // Protect users from depositing into a profile whose credential was never activated.
    unchanged_failure(&mollusk, &prepare, &accounts);
    let pq = enroll_fixture(&mollusk, &mut accounts, &f.trader).key;
    let sign = |intent: Context| {
        let proof: Signature<MlDsa44> = pq.sign(&intent.signing_bytes());
        withdrawal(&f, intent, &proof.encode())
    };
    // A corrupt fourth ATA fails after the first two accounts were created; all
    // account creations and payer rent funding are rolled back.
    let mut corrupt = accounts.clone();
    corrupt.iter_mut().find(|(key, _)| *key == f.quote_user).unwrap().1.data.fill(0);
    clear_logs(&mollusk);
    unchanged_failure(&mollusk, &prepare, &corrupt);
    assert!(has_failed_program_log(&mollusk, &ASSOCIATED_TOKEN));
    assert!(mollusk.logger.as_ref().unwrap().borrow().get_recorded_content().contains(&format!("Program {TOKEN} success")));
    let mut wrong_address = prepare.clone(); wrong_address.accounts[5] = rw(f.base_vault);
    unchanged_failure(&mollusk, &wrong_address, &accounts);
    let setup_cu = checked(&mollusk, &prepare, &mut accounts);
    let before_idempotent = accounts.clone();
    checked(&mollusk, &prepare, &mut accounts);
    assert_eq!(accounts, before_idempotent);
    assert_eq!(balance(&accounts, wallet_base), 0);
    assert_eq!(f.quote_balance(&accounts, wallet_quote), 0);
    let profile_before = value(&accounts, f.trader.profile).data.clone();
    let market_before = value(&accounts, f.market).clone();
    let protected_before = f.quote_balance(&accounts, f.quote_user);

    checked(&mollusk, &ix(quote::mint_to_checked(&QUOTE_TOKEN, &f.quote_mint, &wallet_quote, &f.trader.user, &[], 500 * SCALE, DECIMALS).unwrap()), &mut accounts);
    let fund = deposit(&f, 100 * SCALE);
    let mut no_signer = fund.clone(); no_signer.accounts[0] = rw(f.trader.user);
    let mut reverse = fund.clone(); reverse.accounts.swap(5, 6);
    let mut substitute = fund.clone(); substitute.accounts[6] = rw(f.empty_quote_user);
    let mut wrong_mint = fund.clone(); wrong_mint.accounts[4] = ro(f.trader.mint);
    let mut wrong_program = fund.clone(); wrong_program.accounts[8] = ro(TOKEN);
    let mut trailing = fund.clone(); trailing.data.push(0);
    for bad in [no_signer, reverse, substitute, wrong_mint, wrong_program, trailing, deposit(&f, 0)] {
        unchanged_failure(&mollusk, &bad, &accounts);
    }
    let mut wrong_owner = accounts.clone();
    let account = &mut wrong_owner.iter_mut().find(|(key, _)| *key == f.quote_user).unwrap().1;
    let mut state = spl_token_interface::state::Account::unpack(&account.data).unwrap();
    state.owner = f.trader.user;
    spl_token_interface::state::Account::pack(state, &mut account.data).unwrap();
    unchanged_failure(&mollusk, &fund, &wrong_owner);
    let mut close_authority = accounts.clone();
    let account = &mut close_authority.iter_mut().find(|(key, _)| *key == f.quote_user).unwrap().1;
    let mut state = spl_token_interface::state::Account::unpack(&account.data).unwrap();
    state.close_authority = COption::Some(f.trader.user);
    spl_token_interface::state::Account::pack(state, &mut account.data).unwrap();
    unchanged_failure(&mollusk, &fund, &close_authority);
    checked(&mollusk, &ix(quote::approve_checked(&QUOTE_TOKEN, &wallet_quote, &f.quote_mint, &f.trader.profile,
        &f.trader.user, &[], SCALE, DECIMALS).unwrap()), &mut accounts);
    unchanged_failure(&mollusk, &fund, &accounts);
    checked(&mollusk, &ix(quote::revoke(&QUOTE_TOKEN, &wallet_quote, &f.trader.user, &[]).unwrap()), &mut accounts);
    clear_logs(&mollusk);
    unchanged_failure(&mollusk, &deposit(&f, 501 * SCALE), &accounts);
    assert!(has_failed_program_log(&mollusk, &QUOTE_TOKEN));
    let deposit_cu = checked(&mollusk, &fund, &mut accounts);
    assert_eq!(f.quote_balance(&accounts, wallet_quote), 400 * SCALE);
    assert_eq!(f.quote_balance(&accounts, f.quote_user), protected_before + 100 * SCALE);
    assert_eq!(value(&accounts, f.trader.profile).data, profile_before);
    assert_eq!(value(&accounts, f.market), &market_before);

    // The ordinary wallet cannot spend, delegate, burn, or replace authority on
    // the profile's legacy SPL quote account.
    for bad in [
        quote::transfer_checked(&QUOTE_TOKEN, &f.quote_user, &f.quote_mint, &wallet_quote, &f.trader.user, &[], SCALE, DECIMALS).unwrap(),
        quote::approve_checked(&QUOTE_TOKEN, &f.quote_user, &f.quote_mint, &f.trader.user, &f.trader.user, &[], SCALE, DECIMALS).unwrap(),
        quote::burn_checked(&QUOTE_TOKEN, &f.quote_user, &f.quote_mint, &f.trader.user, &[], SCALE, DECIMALS).unwrap(),
        quote::set_authority(&QUOTE_TOKEN, &f.quote_user, Some(&f.trader.user), quote::AuthorityType::AccountOwner, &f.trader.user, &[]).unwrap(),
    ] { unchanged_failure(&mollusk, &ix(bad), &accounts); }
    let intent = context(&f, 75 * SCALE, 0);
    let withdraw = sign(intent);
    let mut altered_amount = withdraw.clone(); altered_amount.data[8] ^= 1;
    let mut altered_destination = withdraw.clone(); altered_destination.accounts[5] = rw(f.empty_quote_user);
    let mut missing_owner = withdraw.clone(); missing_owner.accounts[0] = rw(f.trader.user);
    let mut readonly_profile = withdraw.clone(); readonly_profile.accounts[1] = ro(f.trader.profile);
    for bad in [withdrawal(&f, intent, &[0; 2420]), altered_amount, altered_destination, missing_owner, readonly_profile,
        sign(Context { market: [0; 32], ..intent }), sign(Context { deployment: [9; 32], ..intent }),
        sign(Context { epoch: 1, ..intent }), sign(Context { expiry_slot: 10, ..intent }), sign(Context { expiry_slot: 161, ..intent })] {
        unchanged_failure(&mollusk, &bad, &accounts);
    }
    let insufficient = sign(context(&f, protected_before + 100 * SCALE + 1, 0));
    clear_logs(&mollusk);
    unchanged_failure(&mollusk, &insufficient, &accounts);
    assert!(has_failed_program_log(&mollusk, &QUOTE_TOKEN));
    let withdrawal_cu = checked(&mollusk, &withdraw, &mut accounts);
    assert_eq!(f.quote_balance(&accounts, wallet_quote), 475 * SCALE);
    assert_eq!(f.quote_balance(&accounts, f.quote_user), protected_before + 25 * SCALE);
    assert_eq!(value(&accounts, f.trader.profile).data[72..80], 1u64.to_le_bytes());
    assert_eq!(value(&accounts, f.market), &market_before);
    unchanged_failure(&mollusk, &withdraw, &accounts);
    eprintln!("native quote setup {setup_cu} CU / {} v1 bytes; deposit {deposit_cu} CU / {} bytes; withdrawal {withdrawal_cu} CU / {} bytes",
        measure_size(&f.trader.user, &prepare), measure_size(&f.trader.user, &fund), measure_size(&f.trader.user, &withdraw));
}
