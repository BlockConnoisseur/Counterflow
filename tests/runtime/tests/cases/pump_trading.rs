//! Protected pump.fun trading from the vault trading account (CF-33): the trading account moves SOL
//! or tokens only with the profile's ML-DSA-44 intent, the vault refuses routes the intent does not
//! name or that expose another holding, and withdrawals reach only the owner's wallet.
use super::*;

const PUMP: Pubkey = solana_program::pubkey!("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const SOL: Pubkey = solana_program::pubkey!("So11111111111111111111111111111111111111112");
const TRADER_SOL: u64 = 2_000_000_000;

fn trader(f: &Fixture) -> Pubkey { Pubkey::find_program_address(&[b"cf-trader", f.user.as_ref()], &VAULT_ID).0 }
fn pda(seeds: &[&[u8]]) -> Pubkey { Pubkey::find_program_address(seeds, &PUMP).0 }

/// A `buy_exact_sol_in` route: the vault prefix, then pump.fun's 16 accounts in its order.
fn buy(f: &Fixture, mint: Pubkey, context: Context, proof: &[u8]) -> Instruction {
    let trader = trader(f);
    let held = ata(&trader, &mint, &SPL_TOKEN);
    let curve = Pubkey::new_from_array(context.market);
    let mut data = b"CFPUMP01".to_vec();
    data.push(0);
    for field in [context.max_input, context.min_output, context.nonce, context.expiry_slot] { data.extend_from_slice(&field.to_le_bytes()); }
    data.extend_from_slice(proof);
    Instruction::new_with_bytes(VAULT_ID, &data, vec![
        signer(f.user), rw(f.profile), rw(trader), ro(mint), rw(held), ro(SPL_TOKEN), ro(SYSTEM), ro(ASSOCIATED_TOKEN),
        ro(pda(&[b"global"])), rw(Pubkey::new_from_array([9; 32])), ro(mint), rw(curve), rw(ata(&curve, &mint, &SPL_TOKEN)), rw(held), rw(trader),
        ro(SYSTEM), ro(SPL_TOKEN), rw(pda(&[b"creator-vault", f.user.as_ref()])), ro(pda(&[b"__event_authority"])), ro(PUMP),
        ro(pda(&[b"global_volume_accumulator"])), rw(pda(&[b"user_volume_accumulator", trader.as_ref()])), ro(Pubkey::new_from_array([8; 32])), ro(Pubkey::new_from_array([7; 32]))])
}

fn trader_withdraw(f: &Fixture, token: Option<Pubkey>, context: Context, proof: &[u8]) -> Instruction {
    let trader = trader(f);
    let mut data = b"CFTRWD01".to_vec();
    for field in [context.max_input, context.nonce, context.expiry_slot] { data.extend_from_slice(&field.to_le_bytes()); }
    data.extend_from_slice(proof);
    let mut accounts = vec![signer(f.user), rw(f.profile), rw(trader), ro(SYSTEM)];
    if let Some(mint) = token {
        accounts.extend([ro(mint), rw(ata(&trader, &mint, &SPL_TOKEN)), rw(ata(&f.user, &mint, &SPL_TOKEN)), ro(SPL_TOKEN), ro(ASSOCIATED_TOKEN)]);
    }
    let mut instruction = Instruction::new_with_bytes(VAULT_ID, &data, accounts);
    instruction.accounts[0].is_writable = true;
    instruction
}

fn withdraw_intent(f: &Fixture, token: Option<Pubkey>, amount: u64, nonce: u64) -> Context {
    let trader = trader(f);
    let (source, destination, asset) = match token {
        None => (trader, f.user, SOL),
        Some(mint) => (ata(&trader, &mint, &SPL_TOKEN), ata(&f.user, &mint, &SPL_TOKEN), mint),
    };
    Context { operation: Operation::Withdraw, deployment: DEPLOYMENT, program: VAULT_ID.to_bytes(), owner: f.user.to_bytes(),
        profile: f.profile.to_bytes(), source: source.to_bytes(), destination: destination.to_bytes(), input_mint: asset.to_bytes(),
        output_mint: asset.to_bytes(), market: trader.to_bytes(), epoch: 0, nonce, expiry_slot: 100, max_input: amount, min_output: amount, max_fee: 0 }
}

fn nonce(accounts: &[(Pubkey, Account)], f: &Fixture) -> u64 { u64::from_le_bytes(value(accounts, f.profile).data[72..80].try_into().unwrap()) }

#[test]
fn pump_trading_is_bounded_by_the_intent_and_withdrawals_need_pq() {
    let mut mollusk = runtime();
    mollusk_svm_programs_token::token::add_program(&mut mollusk);
    mollusk_svm_programs_token::associated_token::add_program(&mut mollusk);
    let f = Fixture::new();
    let trader = trader(&f);
    let mut accounts = vec![
        (f.user, Account { lamports: 10_000_000_000, ..Account::default() }), (f.profile, Account::default()),
        (trader, Account { lamports: TRADER_SOL, owner: SYSTEM, ..Account::default() }),
        mollusk_svm::program::keyed_account_for_system_program(),
        fixture_program(VAULT_ID), fixture_program(TOKEN), fixture_program(SPL_TOKEN), fixture_program(ASSOCIATED_TOKEN), fixture_program(PUMP),
    ];
    let mint = new_mint(&mollusk, &mut accounts, SPL_TOKEN, f.user, None, &[], &[]);
    let other = new_mint(&mollusk, &mut accounts, SPL_TOKEN, f.user, None, &[], &[]);
    // The trading account already holds 1,000 of `mint` and some `other`; the owner wallet holds none.
    for token in [mint, other] {
        accounts.extend([(ata(&trader, &token, &SPL_TOKEN), Account::default()), (ata(&f.user, &token, &SPL_TOKEN), Account::default())]);
        checked(&mollusk, &create_ata(f.user, trader, token, SPL_TOKEN), &mut accounts);
        checked(&mollusk, &ix(spl_token_interface::instruction::mint_to_checked(&SPL_TOKEN, &token, &ata(&trader, &token, &SPL_TOKEN), &f.user, &[], 1_000, DECIMALS).unwrap()), &mut accounts);
    }
    let held = ata(&trader, &mint, &SPL_TOKEN);
    let pq = enroll_fixture(&mollusk, &mut accounts, &f).key;
    let sign = |context: Context| { let proof: Signature<MlDsa44> = pq.sign(&context.signing_bytes()); proof.encode().to_vec() };

    // The wallet key alone cannot move the trading account's tokens. (SOL needs the trading
    // account's own signature, which only the vault can produce; the harness does not check
    // signatures, so that case is covered by the program-address derivation, not here.)
    let wallet_attacks = [
        ix(spl_token_interface::instruction::transfer_checked(&SPL_TOKEN, &held, &mint, &ata(&f.user, &mint, &SPL_TOKEN), &f.user, &[], 1, DECIMALS).unwrap()),
    ];
    for attack in wallet_attacks { refused(&mollusk, &attack, &accounts); }

    let curve = Pubkey::new_unique();
    let context = Context { operation: Operation::Swap, deployment: DEPLOYMENT, program: VAULT_ID.to_bytes(), owner: f.user.to_bytes(),
        profile: f.profile.to_bytes(), source: trader.to_bytes(), destination: held.to_bytes(), input_mint: SOL.to_bytes(),
        output_mint: mint.to_bytes(), market: curve.to_bytes(), epoch: 0, nonce: nonce(&accounts, &f), expiry_slot: 100,
        max_input: 100_000_000, min_output: 1, max_fee: 0 };
    let good = buy(&f, mint, context, &sign(context));
    let stranger = Pubkey::new_unique();
    let edit = |index: usize, meta: AccountMeta| { let mut bad = good.clone(); bad.accounts[index] = meta; bad };
    let mut extra = good.clone(); extra.accounts.push(ro(stranger));
    let mut altered_spend = good.clone(); altered_spend.data[9] ^= 1;
    let mut sell_side = good.clone(); sell_side.data[8] = 1;
    let mut bad_side = good.clone(); bad_side.data[8] = 7;
    let mut wrong_trader = good.clone(); wrong_trader.accounts[2] = rw(stranger); wrong_trader.accounts[14] = rw(stranger);
    for bad in [
        extra, altered_spend, sell_side, bad_side, wrong_trader,
        edit(0, rw(f.user)),                                   // the wallet signature is required too
        edit(1, ro(f.profile)),                                // the nonce must be able to advance
        edit(19, ro(stranger)),                                // only pump.fun
        edit(10, ro(other)),                                   // the venue's mint is the intent's mint
        buy(&f, mint, Context { market: stranger.to_bytes(), ..context }, &sign(context)),
        buy(&f, mint, Context { max_input: 200_000_000, ..context }, &sign(context)), // amount differs from the signed one
        buy(&f, mint, context, &sign(Context { operation: Operation::Withdraw, ..context })),
        buy(&f, mint, context, &[0; 2420]),
    ] {
        refused(&mollusk, &bad, &accounts);
    }
    for (case, index, meta) in [
        ("venue token account", 13, rw(stranger)),
        ("venue signer", 14, rw(f.user)),
        ("another holding exposed", 9, rw(ata(&trader, &other, &SPL_TOKEN))),
        ("owner exposed", 17, rw(f.user)),
        ("profile exposed", 22, ro(f.profile)),
    ] {
        let bad = edit(index, meta);
        let result = mollusk.process_instruction(&bad, &with_named(&bad, &accounts)).program_result;
        assert!(format!("{result:?}").contains("Custom(144)"), "{case}: {result:?}");
    }
    // The correctly signed buy passes every vault check and fails only inside pump.fun, which this
    // harness does not load; the devnet rehearsal exercises the real program.
    clear_logs(&mollusk);
    refused(&mollusk, &good, &accounts);
    assert!(has_failed_program_log(&mollusk, &PUMP) || mollusk.logger.as_ref().unwrap().borrow().get_recorded_content().iter().any(|line| line.contains(&PUMP.to_string())),
        "the vault reached pump.fun");
    assert_eq!(value(&accounts, trader).lamports, TRADER_SOL);

    // Withdrawals: SOL to the owner, then tokens to the owner's token account.
    for (token, amount) in [(None, 500_000_000), (Some(mint), 400)] {
        let n = nonce(&accounts, &f);
        let good_context = withdraw_intent(&f, token, amount, n);
        let withdraw = trader_withdraw(&f, token, good_context, &sign(good_context));
        let mut altered = withdraw.clone(); altered.data[8] ^= 1;
        let mut wallet_only = withdraw.clone(); wallet_only.accounts[0] = rw(f.user);
        let mut readonly_profile = withdraw.clone(); readonly_profile.accounts[1] = ro(f.profile);
        for bad in [altered, wallet_only, readonly_profile, trader_withdraw(&f, token, good_context, &[0; 2420]),
            trader_withdraw(&f, token, good_context, &sign(Context { destination: stranger.to_bytes(), ..good_context })),
            trader_withdraw(&f, token, good_context, &sign(Context { market: stranger.to_bytes(), ..good_context })),
            trader_withdraw(&f, token, good_context, &sign(Context { nonce: n + 1, ..good_context })),
            trader_withdraw(&f, token, good_context, &sign(Context { expiry_slot: 10, ..good_context }))] {
            refused(&mollusk, &bad, &accounts);
        }
        let (owner_sol, trader_sol) = (value(&accounts, f.user).lamports, value(&accounts, trader).lamports);
        checked(&mollusk, &withdraw, &mut accounts);
        match token {
            None => {
                assert_eq!(value(&accounts, trader).lamports, trader_sol - amount);
                assert_eq!(value(&accounts, f.user).lamports, owner_sol + amount);
            }
            Some(mint) => {
                assert_eq!(balance(&accounts, ata(&trader, &mint, &SPL_TOKEN)), 1_000 - amount);
                assert_eq!(balance(&accounts, ata(&f.user, &mint, &SPL_TOKEN)), amount);
            }
        }
        assert_eq!(nonce(&accounts, &f), n + 1);
        refused(&mollusk, &withdraw, &accounts); // no replay
    }
}
