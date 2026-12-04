use super::*;
use counterflow_runtime_common::POLICY_SEED;
use spl_token_2022_interface::extension::{BaseStateWithExtensions, StateWithExtensions,
    metadata_pointer::MetadataPointer, transfer_hook::TransferHook};
use spl_token_metadata_interface::{instruction as metadata_instruction, state::TokenMetadata};

const NONCE: [u8; 32] = [93; 32];
const NAME: &str = "Counterflow Launch";
const SYMBOL: &str = "CFL";
const URI: &str = "https://example.invalid/counterflow.json";

fn fixture() -> MarketFixture {
    let mut trader = Fixture::new();
    trader.mint = Pubkey::find_program_address(&[b"cf-launch-mint", trader.user.as_ref(), &NONCE], &VAULT_ID).0;
    trader.extra = spl_transfer_hook_interface::get_extra_account_metas_address(&trader.mint, &HOOK_ID);
    trader.policy = Pubkey::find_program_address(&[POLICY_SEED, trader.mint.as_ref()], &HOOK_ID).0;
    let quote_mint = Pubkey::new_unique();
    let market = Pubkey::find_program_address(&[MARKET_SEED, trader.mint.as_ref(), quote_mint.as_ref()], &VAULT_ID).0;
    let ata = |owner: Pubkey, mint: Pubkey, program: Pubkey| {
        Pubkey::find_program_address(&[owner.as_ref(), program.as_ref(), mint.as_ref()], &ASSOCIATED_TOKEN).0
    };
    trader.held = ata(trader.profile, trader.mint, TOKEN);
    MarketFixture { market, base_vault: ata(market, trader.mint, TOKEN),
        quote_vault: ata(market, quote_mint, QUOTE_TOKEN), quote_mint,
        quote_user: ata(trader.profile, quote_mint, QUOTE_TOKEN), empty_quote_user: Pubkey::new_unique(), trader }
}

fn launch_instruction(f: &MarketFixture) -> Instruction {
    let mut data = b"CFLNCH01".to_vec();
    data.extend_from_slice(&NONCE);
    data.extend_from_slice(&[NAME.len() as u8, SYMBOL.len() as u8]);
    data.extend_from_slice(&(URI.len() as u16).to_le_bytes());
    for value in [NAME, SYMBOL, URI] { data.extend_from_slice(value.as_bytes()); }
    Instruction::new_with_bytes(VAULT_ID, &data, vec![
        signer(f.trader.user), rw(f.trader.mint), rw(f.market), ro(f.quote_mint), rw(f.base_vault), rw(f.quote_vault),
        rw(f.trader.extra), rw(f.trader.policy), ro(HOOK_ID), ro(VAULT_ID), ro(TOKEN), ro(QUOTE_TOKEN), ro(SYSTEM), ro(ASSOCIATED_TOKEN),
    ])
}

fn unchanged_failure(mollusk: &Mollusk, instruction: &Instruction, accounts: &[(Pubkey, Account)]) {
    let result = mollusk.process_instruction(instruction, accounts);
    assert!(result.program_result.is_err());
    for (key, before) in accounts { assert_eq!(value(&result.resulting_accounts, *key), before, "rollback {key}"); }
}

#[test]
fn native_launch_atomically_creates_immutable_mint_and_market_then_settles_first_protected_trade() {
    let mut mollusk = runtime();
    mollusk_svm_programs_token::token::add_program(&mut mollusk);
    mollusk_svm_programs_token::associated_token::add_program(&mut mollusk);
    let f = fixture();
    let rent = &mollusk.sysvars().rent;
    let alloc = |len, owner| Account { lamports: rent.minimum_balance(len), data: vec![0; len], owner, ..Account::default() };
    let mut accounts = vec![
        (f.trader.user, Account { lamports: 10_000_000_000, ..Account::default() }),
        (f.quote_mint, alloc(spl_token_interface::state::Mint::LEN, QUOTE_TOKEN)),
        (f.quote_user, alloc(spl_token_interface::state::Account::LEN, QUOTE_TOKEN)),
        (f.trader.held, alloc(ExtensionType::try_calculate_account_len::<TokenAccount>(&[ExtensionType::TransferHookAccount]).unwrap(), TOKEN)),
        mollusk_svm::program::keyed_account_for_system_program(),
        fixture_program(VAULT_ID), fixture_program(HOOK_ID), fixture_program(TOKEN), fixture_program(QUOTE_TOKEN), fixture_program(ASSOCIATED_TOKEN),
    ];
    for key in [f.trader.mint, f.market, f.base_vault, f.quote_vault, f.trader.extra, f.trader.policy,
        f.trader.profile, f.base_permit(true), f.base_permit(false)] { accounts.push((key, Account::default())); }
    // Unsolicited lamports do not block the deterministic mint address.
    accounts.iter_mut().find(|(key, _)| *key == f.trader.mint).unwrap().1.lamports = 1;
    use spl_token_interface::instruction as quote;
    checked(&mollusk, &ix(quote::initialize_mint2(&QUOTE_TOKEN, &f.quote_mint, &f.trader.user, None, DECIMALS).unwrap()), &mut accounts);
    checked(&mollusk, &ix(quote::initialize_account3(&QUOTE_TOKEN, &f.quote_user, &f.quote_mint, &f.trader.profile).unwrap()), &mut accounts);
    checked(&mollusk, &ix(quote::mint_to_checked(&QUOTE_TOKEN, &f.quote_mint, &f.quote_user, &f.trader.user, &[], 1000 * SCALE, DECIMALS).unwrap()), &mut accounts);
    let launch = launch_instruction(&f);
    let mut no_signature = launch.clone(); no_signature.accounts[0] = rw(f.trader.user);
    let mut wrong_nonce = launch.clone(); wrong_nonce.data[8] ^= 1;
    let mut wrong_hook = launch.clone(); wrong_hook.accounts[8] = ro(QUOTE_TOKEN);
    let mut wrong_vault = launch.clone(); wrong_vault.accounts[4] = rw(f.quote_vault);
    let mut malformed = launch.clone(); malformed.data.push(0);
    let mut invalid_name = launch.clone(); invalid_name.data[40] = 33;
    let mut invalid_symbol = launch.clone(); invalid_symbol.data[44 + NAME.len()] = b'a';
    for bad in [no_signature, wrong_nonce, wrong_hook, wrong_vault, malformed, invalid_name, invalid_symbol] {
        unchanged_failure(&mollusk, &bad, &accounts);
    }
    // Force a late ATA CPI failure after mint, metadata and hook initialization.
    // Every intermediate account and all payer rent must roll back together.
    let mut late_failure = accounts.clone();
    late_failure.iter_mut().find(|(key, _)| *key == f.quote_vault).unwrap().1 = alloc(spl_token_interface::state::Account::LEN, QUOTE_TOKEN);
    clear_logs(&mollusk);
    unchanged_failure(&mollusk, &launch, &late_failure);
    assert!(mollusk.logger.as_ref().unwrap().borrow().get_recorded_content().contains(&format!("Program {HOOK_ID} success")));

    let launch_cu = checked(&mollusk, &launch, &mut accounts);
    let mint_data = value(&accounts, f.trader.mint).data.clone();
    let mint = StateWithExtensions::<Mint>::unpack(&mint_data).unwrap();
    assert_eq!(mint.base.supply, SUPPLY);
    assert_eq!(mint.base.decimals, DECIMALS);
    assert!(mint.base.mint_authority.is_none());
    assert!(mint.base.freeze_authority.is_none());
    let hook = mint.get_extension::<TransferHook>().unwrap();
    assert_eq!(Option::<Pubkey>::from(hook.program_id), Some(HOOK_ID));
    assert!(Option::<Pubkey>::from(hook.authority).is_none());
    let pointer = mint.get_extension::<MetadataPointer>().unwrap();
    assert_eq!(Option::<Pubkey>::from(pointer.metadata_address), Some(f.trader.mint));
    assert!(Option::<Pubkey>::from(pointer.authority).is_none());
    let metadata = mint.get_variable_len_extension::<TokenMetadata>().unwrap();
    assert!(Option::<Pubkey>::from(metadata.update_authority).is_none());
    assert_eq!((metadata.mint, metadata.name.as_str(), metadata.symbol.as_str(), metadata.uri.as_str()), (f.trader.mint, NAME, SYMBOL, URI));
    assert_eq!(balance(&accounts, f.base_vault), SUPPLY);
    assert_eq!(f.quote_balance(&accounts, f.quote_vault), 0);
    assert_eq!(f.market_values(&accounts), [0; 8]);
    assert_eq!(&value(&accounts, f.market).data[200..232], f.trader.user.as_ref());
    assert_eq!(value(&accounts, f.market).data.len(), 288);
    assert!(mollusk.logger.as_ref().unwrap().borrow().get_recorded_content().iter().any(|line| line.starts_with("Program data: Q0ZfTEFVTkNIXzE=")));
    unchanged_failure(&mollusk, &launch, &accounts);
    unchanged_failure(&mollusk, &ix(mint_to_checked(&TOKEN, &f.trader.mint, &f.base_vault, &f.trader.user, &[], 1, DECIMALS).unwrap()), &accounts);
    unchanged_failure(&mollusk, &ix(metadata_instruction::update_field(&TOKEN, &f.trader.mint, &f.trader.user,
        spl_token_metadata_interface::state::Field::Name, "Changed".into())), &accounts);

    checked(&mollusk, &ix(initialize_account3(&TOKEN, &f.trader.held, &f.trader.mint, &f.trader.profile).unwrap()), &mut accounts);
    let pq = enroll_fixture(&mollusk, &mut accounts, &f.trader).key;
    let model = Curve::default().quote_trade(Side::Buy, 100 * SCALE).unwrap();
    let intent = f.intent(Operation::CurveBuy, f.quote_user, 0, 100 * SCALE, model.output, model.fee);
    unchanged_failure(&mollusk, &f.order(intent, &[0; 2420]), &accounts);
    let proof: Signature<MlDsa44> = pq.sign(&intent.signing_bytes());
    let trade = f.order(intent, &proof.encode());
    let trade_cu = checked(&mollusk, &trade, &mut accounts);
    assert!(mollusk.logger.as_ref().unwrap().borrow().get_recorded_content().contains(&format!("Program {HOOK_ID} success")));
    assert_eq!(balance(&accounts, f.trader.held), model.output);
    assert_eq!(balance(&accounts, f.base_vault), SUPPLY - model.output);
    assert_eq!(f.quote_balance(&accounts, f.quote_user), 1000 * SCALE - model.input);
    assert_eq!(f.quote_balance(&accounts, f.quote_vault), model.input);
    assert_eq!(f.market_values(&accounts)[1], model.next.sold());
    assert_eq!(f.market_values(&accounts)[2], model.next.quote());
    assert_eq!(f.market_values(&accounts)[5], model.fee);
    assert_eq!(value(&accounts, f.trader.profile).data[72..80], 1u64.to_le_bytes());
    assert_eq!(value(&accounts, f.trader.mint).data, mint_data);
    assert!(value(&accounts, f.base_permit(true)).data.iter().all(|byte| *byte == 0));
    unchanged_failure(&mollusk, &trade, &accounts);
    eprintln!("atomic launch {launch_cu} CU / {} v1 bytes; first protected buy {trade_cu} CU / {} v1 bytes",
        measure_size(&f.trader.user, &launch), measure_size(&f.trader.user, &trade));
}
