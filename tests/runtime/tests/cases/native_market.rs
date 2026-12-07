use super::{
    Account, Context, DECIMALS, DEPLOYMENT, Fixture, HOOK_ID, INIT_HOOK, Instruction, Mint,
    Mollusk, Operation, Pubkey, SYSTEM, TOKEN, TokenAccount, VAULT_ID, balance, checked,
    clear_logs, enroll_fixture, fixture_program, has_failed_program_log, init_hooked, ix, measure_size, ro,
    runtime, rw, signer, value,
};
use counterflow_bonding_curve::{Amm, Curve, SCALE, SUPPLY, Side};
use counterflow_runtime_common::{MARKET_GRADUATE, MARKET_INIT, MARKET_SEED, MARKET_SWAP};
use ml_dsa::{MlDsa44, Signature, signature::Signer};
use counterflow_authorization::{EPOCH_TERMS, EpochIntent};
use solana_program::program_pack::Pack;
use spl_token_2022_interface::{
    extension::{ExtensionType, transfer_hook::instruction},
    instruction::{
        initialize_mint2, mint_to_checked,
    },
};

const QUOTE_TOKEN: Pubkey = spl_token_interface::ID;
#[path = "native_launch.rs"]
mod native_launch;
#[path = "native_funding.rs"]
mod native_funding;
const ASSOCIATED_TOKEN: Pubkey =
    solana_program::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

struct MarketFixture {
    trader: Fixture,
    market: Pubkey,
    base_vault: Pubkey,
    quote_vault: Pubkey,
    quote_mint: Pubkey,
    quote_user: Pubkey,
    empty_quote_user: Pubkey,
}

impl MarketFixture {
    fn claim_accounts(&self, holder: &Fixture, quote_dest: Pubkey) -> Vec<solana_instruction::AccountMeta> {
        vec![signer(holder.user), rw(holder.profile), rw(self.market), ro(self.trader.mint), ro(self.quote_mint),
            rw(holder.held), rw(quote_dest), rw(self.base_vault), rw(self.quote_vault),
            rw(holder.permit(self.base_vault, holder.held)), ro(self.trader.extra), ro(self.trader.policy),
            ro(HOOK_ID), ro(VAULT_ID), ro(TOKEN), ro(QUOTE_TOKEN), ro(SYSTEM), ro(ASSOCIATED_TOKEN)]
    }

    fn new() -> Self {
        let mut trader = Fixture::new();
        trader.held = Pubkey::find_program_address(&[trader.profile.as_ref(), TOKEN.as_ref(), trader.mint.as_ref()], &ASSOCIATED_TOKEN).0;
        let quote_mint = Pubkey::new_unique();
        let market = Pubkey::find_program_address(
            &[MARKET_SEED, trader.mint.as_ref(), quote_mint.as_ref()],
            &VAULT_ID,
        )
        .0;
        let ata = |mint: &Pubkey, token: &Pubkey| {
            Pubkey::find_program_address(
                &[market.as_ref(), token.as_ref(), mint.as_ref()],
                &ASSOCIATED_TOKEN,
            )
            .0
        };
        Self {
            market,
            base_vault: ata(&trader.mint, &TOKEN),
            quote_vault: ata(&quote_mint, &QUOTE_TOKEN),
            quote_user: Pubkey::find_program_address(&[trader.profile.as_ref(), QUOTE_TOKEN.as_ref(), quote_mint.as_ref()], &ASSOCIATED_TOKEN).0,
            empty_quote_user: Pubkey::new_unique(),
            trader,
            quote_mint,
        }
    }

    fn base_permit(&self, buy: bool) -> Pubkey {
        if buy {
            self.trader.permit(self.base_vault, self.trader.held)
        } else {
            self.trader.permit(self.trader.held, self.base_vault)
        }
    }

    fn intent(
        &self,
        operation: Operation,
        quote_user: Pubkey,
        nonce: u64,
        amount: u64,
        minimum: u64,
        fee: u64,
    ) -> Context {
        let buy = matches!(operation, Operation::CurveBuy | Operation::AmmBuy);
        let (source, dest, input_mint, output_mint) = if buy {
            (
                quote_user,
                self.trader.held,
                self.quote_mint,
                self.trader.mint,
            )
        } else {
            (
                self.trader.held,
                quote_user,
                self.trader.mint,
                self.quote_mint,
            )
        };
        Context {
            operation,
            deployment: DEPLOYMENT,
            program: VAULT_ID.to_bytes(),
            owner: self.trader.user.to_bytes(),
            profile: self.trader.profile.to_bytes(),
            source: source.to_bytes(),
            destination: dest.to_bytes(),
            input_mint: input_mint.to_bytes(),
            output_mint: output_mint.to_bytes(),
            market: self.market.to_bytes(),
            epoch: 0,
            nonce,
            expiry_slot: 100,
            max_input: amount,
            min_output: minimum,
            max_fee: fee,
        }
    }

    fn order(&self, intent: Context, proof: &[u8]) -> Instruction {
        let buy = matches!(intent.operation, Operation::CurveBuy | Operation::AmmBuy);
        let quote_account = Pubkey::new_from_array(if buy {
            intent.source
        } else {
            intent.destination
        });
        let mut data = MARKET_SWAP.to_vec();
        data.push(u8::from(!buy));
        for field in [
            intent.max_input,
            intent.min_output,
            intent.max_fee,
            intent.nonce,
            intent.expiry_slot,
        ] {
            data.extend_from_slice(&field.to_le_bytes());
        }
        data.extend_from_slice(proof);
        Instruction::new_with_bytes(
            VAULT_ID,
            &data,
            vec![
                signer(self.trader.user),
                rw(self.trader.profile),
                rw(self.market),
                ro(self.trader.mint),
                ro(self.quote_mint),
                rw(self.trader.held),
                rw(quote_account),
                rw(self.base_vault),
                rw(self.quote_vault),
                rw(self.base_permit(buy)),
                ro(self.trader.extra),
                ro(self.trader.policy),
                ro(HOOK_ID),
                ro(VAULT_ID),
                ro(TOKEN),
                ro(QUOTE_TOKEN),
                ro(SYSTEM),
            ],
        )
    }

    fn quote_balance(&self, accounts: &[(Pubkey, Account)], account: Pubkey) -> u64 {
        spl_token_interface::state::Account::unpack(&value(accounts, account).data)
            .unwrap()
            .amount
    }

    fn market_values(&self, accounts: &[(Pubkey, Account)]) -> [u64; 8] {
        let state = &value(accounts, self.market).data;
        assert_eq!(&state[..8], b"CFMKT004");
        std::array::from_fn(|index| {
            u64::from_le_bytes(state[136 + 8 * index..144 + 8 * index].try_into().unwrap())
        })
    }

    fn setup(&self, mollusk: &Mollusk) -> Vec<(Pubkey, Account)> {
        let f = &self.trader;
        let rent = &mollusk.sysvars().rent;
        let alloc = |len, owner| Account {
            lamports: rent.minimum_balance(len),
            data: vec![0; len],
            owner,
            ..Account::default()
        };
        let base_len = ExtensionType::try_calculate_account_len::<TokenAccount>(&[
            ExtensionType::TransferHookAccount,
            ExtensionType::ImmutableOwner,
        ])
        .unwrap();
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
            (self.market, Account::default()),
            (self.base_permit(true), Account::default()),
            (self.base_permit(false), Account::default()),
            (
                f.mint,
                alloc(
                    ExtensionType::try_calculate_account_len::<Mint>(&[
                        ExtensionType::TransferHook,
                    ])
                    .unwrap(),
                    TOKEN,
                ),
            ),
            (self.base_vault, alloc(base_len, TOKEN)),
            (f.held, alloc(base_len, TOKEN)),
            (
                self.quote_mint,
                alloc(spl_token_interface::state::Mint::LEN, QUOTE_TOKEN),
            ),
            mollusk_svm::program::keyed_account_for_system_program(),
            fixture_program(HOOK_ID),
            fixture_program(VAULT_ID),
            fixture_program(TOKEN),
            fixture_program(QUOTE_TOKEN),
        ];
        accounts.extend(
            [self.quote_vault, self.quote_user, self.empty_quote_user].map(|key| {
                (
                    key,
                    alloc(spl_token_interface::state::Account::LEN, QUOTE_TOKEN),
                )
            }),
        );
        checked(
            mollusk,
            &ix(instruction::initialize(&TOKEN, &f.mint, None, Some(HOOK_ID)).unwrap()),
            &mut accounts,
        );
        checked(
            mollusk,
            &ix(initialize_mint2(&TOKEN, &f.mint, &f.user, None, DECIMALS).unwrap()),
            &mut accounts,
        );
        checked(
            mollusk,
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
        for (account, authority) in [(self.base_vault, self.market), (f.held, f.profile)] {
            init_hooked(mollusk, &mut accounts, &account, &f.mint, &authority);
        }
        checked(
            mollusk,
            &ix(mint_to_checked(
                &TOKEN,
                &f.mint,
                &self.base_vault,
                &f.user,
                &[],
                SUPPLY,
                DECIMALS,
            )
            .unwrap()),
            &mut accounts,
        );
        use spl_token_interface::instruction as quote;
        checked(
            mollusk,
            &ix(
                quote::initialize_mint2(&QUOTE_TOKEN, &self.quote_mint, &f.user, None, DECIMALS)
                    .unwrap(),
            ),
            &mut accounts,
        );
        for (account, authority) in [
            (self.quote_vault, self.market),
            (self.quote_user, f.profile),
            (self.empty_quote_user, f.profile),
        ] {
            checked(
                mollusk,
                &ix(quote::initialize_account3(
                    &QUOTE_TOKEN,
                    &account,
                    &self.quote_mint,
                    &authority,
                )
                .unwrap()),
                &mut accounts,
            );
        }
        for (destination, amount) in [(self.quote_user, 30_000 * SCALE), (self.quote_vault, 1)] {
            checked(
                mollusk,
                &ix(quote::mint_to_checked(
                    &QUOTE_TOKEN,
                    &self.quote_mint,
                    &destination,
                    &f.user,
                    &[],
                    amount,
                    DECIMALS,
                )
                .unwrap()),
                &mut accounts,
            );
        }
        let initialize = Instruction::new_with_bytes(
            VAULT_ID,
            MARKET_INIT,
            vec![signer(f.user), rw(self.market), rw(f.mint), ro(self.quote_mint),
                 ro(self.base_vault), ro(self.quote_vault), ro(TOKEN), ro(SYSTEM)],
        );
        let mut legacy_initialize = initialize.clone();
        legacy_initialize.data = b"CFMKINI1".to_vec();
        let rejected = mollusk.process_instruction(&legacy_initialize, &accounts);
        assert!(rejected.program_result.is_err());
        for (key, before) in &accounts {
            assert_eq!(value(&rejected.resulting_accounts, *key), before);
        }
        let mut impersonated = initialize.clone();
        impersonated.accounts[0] = signer(self.quote_user);
        assert!(mollusk.process_instruction(&impersonated, &accounts).program_result.is_err());
        checked(mollusk, &initialize, &mut accounts);
        accounts
    }
}

#[test]
fn native_market_executes_protected_curve_and_amm_trades_with_hook_preserving_graduation() {
    let mut mollusk = runtime();
    mollusk_svm_programs_token::token::add_program(&mut mollusk);
    let f = MarketFixture::new();
    let mut accounts = f.setup(&mollusk);
    let pq = enroll_fixture(&mollusk, &mut accounts, &f.trader).key;
    let sign = |intent: Context| {
        let signature: Signature<MlDsa44> = pq.sign(&intent.signing_bytes());
        f.order(intent, &signature.encode())
    };

    let graduate = Instruction::new_with_bytes(
        VAULT_ID,
        MARKET_GRADUATE,
        vec![
            rw(f.market),
            ro(f.trader.mint),
            ro(f.base_vault),
            ro(f.quote_vault),
        ],
    );
    assert!(
        mollusk
            .process_instruction(&graduate, &accounts)
            .program_result
            .is_err()
    );
    assert_eq!(f.market_values(&accounts), [0; 8]);
    assert_eq!(balance(&accounts, f.base_vault), SUPPLY);
    assert_eq!(f.quote_balance(&accounts, f.quote_vault), 1);

    let model_buy = Curve::default()
        .quote_trade(Side::Buy, 100 * SCALE)
        .unwrap();
    let empty_buy = sign(f.intent(
        Operation::CurveBuy,
        f.empty_quote_user,
        0,
        100 * SCALE,
        model_buy.output,
        model_buy.fee,
    ));
    clear_logs(&mollusk);
    let failed = mollusk.process_instruction(&empty_buy, &accounts);
    assert!(failed.program_result.is_err());
    assert!(has_failed_program_log(&mollusk, &QUOTE_TOKEN));
    let hook_success = format!("Program {HOOK_ID} success");
    assert!(
        mollusk
            .logger
            .as_ref()
            .unwrap()
            .borrow()
            .get_recorded_content()
            .contains(&hook_success)
    );
    assert_eq!(f.market_values(&failed.resulting_accounts), [0; 8]);
    assert_eq!(balance(&failed.resulting_accounts, f.trader.held), 0);
    assert_eq!(balance(&failed.resulting_accounts, f.base_vault), SUPPLY);
    assert!(
        value(&failed.resulting_accounts, f.base_permit(true))
            .data
            .is_empty()
    );
    assert_eq!(
        value(&failed.resulting_accounts, f.trader.profile).data[72..80],
        0u64.to_le_bytes()
    );

    let buy = f.intent(
        Operation::CurveBuy,
        f.quote_user,
        0,
        100 * SCALE,
        model_buy.output,
        model_buy.fee,
    );
    let wrong_min = f.intent(
        Operation::CurveBuy,
        f.quote_user,
        0,
        100 * SCALE,
        model_buy.output + 1,
        model_buy.fee,
    );
    let wrong_fee = Context {
        min_output: model_buy.output,
        max_fee: model_buy.fee - 1,
        ..wrong_min
    };
    for bad in [sign(wrong_min), sign(wrong_fee), f.order(buy, &[0; 2420])] {
        assert!(
            mollusk
                .process_instruction(&bad, &accounts)
                .program_result
                .is_err()
        );
    }
    let buy_ix = sign(buy);
    let mut legacy_accounts = accounts.clone();
    legacy_accounts.iter_mut().find(|(key, _)| *key == f.market).unwrap()
        .1.data[..8].copy_from_slice(b"CFMKT001");
    let rejected = mollusk.process_instruction(&buy_ix, &legacy_accounts);
    assert!(rejected.program_result.is_err());
    for (key, before) in &legacy_accounts {
        assert_eq!(value(&rejected.resulting_accounts, *key), before);
    }
    let mut wrong_account = buy_ix.clone();
    wrong_account.accounts[6] = rw(f.empty_quote_user);
    clear_logs(&mollusk);
    let altered = mollusk.process_instruction(&wrong_account, &accounts);
    assert!(altered.program_result.is_err());
    let hook_invoke = format!("Program {HOOK_ID} invoke");
    assert!(
        !mollusk
            .logger
            .as_ref()
            .unwrap()
            .borrow()
            .get_recorded_content()
            .iter()
            .any(|line| line.starts_with(&hook_invoke))
    );
    let curve_buy_cu = checked(&mollusk, &buy_ix, &mut accounts);
    assert!(
        mollusk
            .process_instruction(&buy_ix, &accounts)
            .program_result
            .is_err()
    );
    assert_eq!(balance(&accounts, f.trader.held), model_buy.output);
    assert_eq!(
        f.quote_balance(&accounts, f.quote_user),
        30_000 * SCALE - model_buy.input
    );

    let sale_amount = model_buy.output / 2;
    let model_sell = model_buy.next.quote_trade(Side::Sell, sale_amount).unwrap();
    let sell_ix = sign(f.intent(
        Operation::CurveSell,
        f.quote_user,
        1,
        sale_amount,
        model_sell.output,
        model_sell.fee,
    ));
    let curve_sell_cu = checked(&mollusk, &sell_ix, &mut accounts);
    assert_eq!(
        balance(&accounts, f.trader.held),
        model_buy.output - sale_amount
    );
    assert_eq!(
        f.quote_balance(&accounts, f.quote_vault),
        model_sell.next.quote() + model_sell.next.fees() + 1
    );

    let cap = 22_000 * SCALE;
    let final_buy = model_sell.next.quote_trade(Side::Buy, cap).unwrap();
    assert!(final_buy.input < cap);
    let quote_before = f.quote_balance(&accounts, f.quote_user);
    let final_ix = sign(f.intent(
        Operation::CurveBuy,
        f.quote_user,
        2,
        cap,
        final_buy.output,
        final_buy.fee,
    ));
    let final_cu = checked(&mollusk, &final_ix, &mut accounts);
    assert_eq!(
        quote_before - f.quote_balance(&accounts, f.quote_user),
        final_buy.input
    );
    assert_eq!(f.market_values(&accounts)[2], 10_811_388_301);
    assert!(
        mollusk
            .process_instruction(
                &sign(f.intent(Operation::CurveBuy, f.quote_user, 3, SCALE, 1, SCALE)),
                &accounts
            )
            .program_result
            .is_err()
    );
    let base_before = balance(&accounts, f.base_vault);
    let quote_before = f.quote_balance(&accounts, f.quote_vault);
    let mint_before = value(&accounts, f.trader.mint).data.clone();
    let migration_cu = checked(&mollusk, &graduate, &mut accounts);
    let expected_seed = final_buy.next.graduation_seed().unwrap();
    assert_eq!(
        f.market_values(&accounts),
        [
            1,
            final_buy.next.sold(),
            0,
            expected_seed.base,
            expected_seed.quote,
            expected_seed.accrued_fees,
            0,
            expected_seed.surplus_base,
        ]
    );
    assert_eq!(balance(&accounts, f.base_vault), base_before);
    assert_eq!(f.quote_balance(&accounts, f.quote_vault), quote_before);
    assert_eq!(value(&accounts, f.trader.mint).data, mint_before);
    assert!(
        mollusk
            .process_instruction(&graduate, &accounts)
            .program_result
            .is_err()
    );

    let amm = Amm {
        base: expected_seed.base,
        quote: expected_seed.quote,
        base_fees: 0,
        quote_fees: expected_seed.accrued_fees,
    };
    let next_buy = amm.quote_trade(Side::Buy, 100 * SCALE).unwrap();
    let previous_phase = sign(f.intent(
        Operation::CurveBuy,
        f.quote_user,
        3,
        next_buy.input,
        next_buy.output,
        next_buy.fee,
    ));
    assert!(
        mollusk
            .process_instruction(&previous_phase, &accounts)
            .program_result
            .is_err()
    );
    let amm_buy_ix = sign(f.intent(
        Operation::AmmBuy,
        f.quote_user,
        3,
        next_buy.input,
        next_buy.output,
        next_buy.fee,
    ));
    let amm_buy_cu = checked(&mollusk, &amm_buy_ix, &mut accounts);
    assert!(
        mollusk
            .logger
            .as_ref()
            .unwrap()
            .borrow()
            .get_recorded_content()
            .contains(&hook_success)
    );
    let next_sell = next_buy
        .next
        .quote_trade(Side::Sell, next_buy.output / 2)
        .unwrap();
    let amm_sell_ix = sign(f.intent(
        Operation::AmmSell,
        f.quote_user,
        4,
        next_sell.input,
        next_sell.output,
        next_sell.fee,
    ));
    let amm_sell_cu = checked(&mollusk, &amm_sell_ix, &mut accounts);
    assert!(
        mollusk
            .logger
            .as_ref()
            .unwrap()
            .borrow()
            .get_recorded_content()
            .contains(&hook_success)
    );
    assert_eq!(
        f.market_values(&accounts)[3..7],
        [
            next_sell.next.base,
            next_sell.next.quote,
            next_sell.next.quote_fees,
            next_sell.next.base_fees,
        ]
    );
    assert_eq!(
        balance(&accounts, f.base_vault),
        next_sell.next.base + expected_seed.surplus_base + next_sell.next.base_fees
    );
    assert_eq!(
        f.quote_balance(&accounts, f.quote_vault),
        next_sell.next.quote + next_sell.next.quote_fees + 1
    );
    assert_eq!(
        value(&accounts, f.trader.profile).data[72..80],
        5u64.to_le_bytes()
    );
    assert!(
        value(&accounts, f.base_permit(true))
            .data
            .iter()
            .all(|byte| *byte == 0)
    );
    assert!(
        value(&accounts, f.base_permit(false))
            .data
            .iter()
            .all(|byte| *byte == 0)
    );
    eprintln!(
        "local market CU: curve buy {curve_buy_cu}, sale {curve_sell_cu}, threshold buy {final_cu}, graduation {migration_cu}, AMM buy {amm_buy_cu}, AMM sell {amm_sell_cu}"
    );
    eprintln!(
        "market wire bytes: swap {}, graduation {}",
        measure_size(&f.trader.user, &buy_ix),
        measure_size(&f.trader.user, &graduate)
    );
}

#[test]
fn native_rewards_pay_real_fees_and_reject_duplicate_forged_or_redirected_claims() {
    use counterflow_bonding_curve::fees::allocate;
    use solana_sha256_hasher::hashv;
    let mut mollusk = runtime();
    mollusk_svm_programs_token::token::add_program(&mut mollusk);
    mollusk_svm_programs_token::associated_token::add_program(&mut mollusk);
    let f = MarketFixture::new();
    let mut accounts = f.setup(&mollusk);
    accounts.push(fixture_program(ASSOCIATED_TOKEN));
    let pq = enroll_fixture(&mollusk, &mut accounts, &f.trader).key;
    let fill = Curve::default().quote_trade(Side::Buy, 25_000 * SCALE).unwrap();
    let intent = f.intent(Operation::CurveBuy, f.quote_user, 0, 25_000 * SCALE, fill.output, fill.fee);
    let proof: Signature<MlDsa44> = pq.sign(&intent.signing_bytes());
    checked(&mollusk, &f.order(intent, &proof.encode()), &mut accounts);
    let creator_claim = Instruction::new_with_bytes(VAULT_ID,
        &[b"CFCREAT1".as_slice(), &[0u8; 16]].concat(), f.claim_accounts(&f.trader, f.quote_user));
    let reject = |vm: &Mollusk, ix: &Instruction, state: &Vec<(Pubkey, Account)>| {
        let result = vm.process_instruction(ix, state);
        assert!(result.program_result.is_err(), "unexpected success");
        for (key, before) in state { assert_eq!(value(&result.resulting_accounts, *key), before, "failed claim changed {key}"); }
    };
    let mut redirected = creator_claim.clone(); redirected.accounts[6] = rw(f.empty_quote_user);
    reject(&mollusk, &redirected, &accounts);
    let mut unsigned = creator_claim.clone(); unsigned.accounts[0].is_signer = false;
    reject(&mollusk, &unsigned, &accounts);
    let before_quote = f.quote_balance(&accounts, f.quote_user);
    let quote_fee = allocate(fill.next.fees()).creator;
    checked(&mollusk, &creator_claim, &mut accounts);
    assert_eq!(f.quote_balance(&accounts, f.quote_user) - before_quote, quote_fee);
    reject(&mollusk, &creator_claim, &accounts);
    let graduate = Instruction::new_with_bytes(VAULT_ID, MARKET_GRADUATE,
        vec![rw(f.market), ro(f.trader.mint), ro(f.base_vault), ro(f.quote_vault)]);
    checked(&mollusk, &graduate, &mut accounts);
    let seed = fill.next.graduation_seed().unwrap();
    let amm = Amm { base: seed.base, quote: seed.quote, base_fees: 0, quote_fees: fill.next.fees() };
    let sell = amm.quote_trade(Side::Sell, fill.output / 100).unwrap();
    let intent = f.intent(Operation::AmmSell, f.quote_user, 1, sell.input, sell.output, sell.fee);
    let proof: Signature<MlDsa44> = pq.sign(&intent.signing_bytes());
    checked(&mollusk, &f.order(intent, &proof.encode()), &mut accounts);
    let mut second = creator_claim.clone(); second.data[8..16].copy_from_slice(&quote_fee.to_le_bytes());
    let base_before = balance(&accounts, f.trader.held);
    checked(&mollusk, &second, &mut accounts);
    assert_eq!(balance(&accounts, f.trader.held) - base_before, allocate(sell.next.base_fees).creator);
    reject(&mollusk, &second, &accounts);
    // Native AMM reserves remain intact after both asset payouts.
    assert_eq!(balance(&accounts, f.base_vault), sell.next.base + seed.surplus_base + sell.next.base_fees - allocate(sell.next.base_fees).creator);
    assert_eq!(f.quote_balance(&accounts, f.quote_vault), sell.next.quote + sell.next.quote_fees - quote_fee + 1);

    let mut holder = Fixture::new();
    holder.mint = f.trader.mint;
    holder.held = Pubkey::find_program_address(&[holder.profile.as_ref(), TOKEN.as_ref(), holder.mint.as_ref()], &ASSOCIATED_TOKEN).0;
    let quote_dest = Pubkey::find_program_address(&[holder.profile.as_ref(), QUOTE_TOKEN.as_ref(), f.quote_mint.as_ref()], &ASSOCIATED_TOKEN).0;
    let base_len = ExtensionType::try_calculate_account_len::<TokenAccount>(&[ExtensionType::TransferHookAccount, ExtensionType::ImmutableOwner]).unwrap();
    accounts.extend([(holder.user, Account { lamports: 10_000_000_000, ..Account::default() }),
        (holder.profile, Account::default()), (holder.permit(f.base_vault, holder.held), Account::default()),
        (holder.held, Account { lamports: mollusk.sysvars().rent.minimum_balance(base_len), data: vec![0; base_len], owner: TOKEN, ..Account::default() }),
        (quote_dest, Account { lamports: mollusk.sysvars().rent.minimum_balance(spl_token_interface::state::Account::LEN), data: vec![0; spl_token_interface::state::Account::LEN], owner: QUOTE_TOKEN, ..Account::default() })]);
    init_hooked(&mollusk, &mut accounts, &holder.held, &holder.mint, &holder.profile);
    checked(&mollusk, &ix(spl_token_interface::instruction::initialize_account3(&QUOTE_TOKEN, &quote_dest, &f.quote_mint, &holder.profile).unwrap()), &mut accounts);
    enroll_fixture(&mollusk, &mut accounts, &holder);
    let start = u64::from_le_bytes(value(&accounts, f.market).data[280..288].try_into().unwrap());
    let end = start + 150;
    let quote = allocate(sell.next.quote_fees).holders;
    let base = allocate(sell.next.base_fees).holders;
    let leaf = hashv(&[b"counterflow.holder.leaf.v1", f.market.as_ref(), &end.to_le_bytes(), holder.user.as_ref(), &quote.to_le_bytes(), &base.to_le_bytes()]).to_bytes();
    let sibling = hashv(&[b"counterflow.holder.leaf.v1", f.market.as_ref(), &end.to_le_bytes(), Pubkey::new_unique().as_ref(), &[0;16]]).to_bytes();
    let third = hashv(&[b"counterflow.holder.leaf.v1", f.market.as_ref(), &end.to_le_bytes(), Pubkey::new_unique().as_ref(), &[0;16]]).to_bytes();
    let pair = |a: [u8;32], b: [u8;32]| if a < b { hashv(&[b"counterflow.holder.node.v1", &a, &b]).to_bytes() } else { hashv(&[b"counterflow.holder.node.v1", &b, &a]).to_bytes() };
    let sibling_level_two = pair(third, third);
    let root = pair(pair(leaf, sibling), sibling_level_two);
    let publisher = solana_program::pubkey!("92CudvFbL7Tyw2RkWC7NU1ehdNBSjy8FEG1TsJaN8wgz");
    let epoch = Pubkey::find_program_address(&[b"cf-reward-epoch", f.market.as_ref(), &end.to_le_bytes()], &VAULT_ID).0;
    let receipt = Pubkey::find_program_address(&[b"cf-holder-claim", epoch.as_ref(), holder.user.as_ref()], &VAULT_ID).0;
    accounts.extend([(publisher, Account { lamports: 10_000_000_000, ..Account::default() }), (epoch, Account::default()), (receipt, Account::default())]);
    // The publisher holds its own ML-DSA-44 profile; each epoch carries a proof over its exact terms.
    let mut publisher_fixture = Fixture::new();
    publisher_fixture.user = publisher;
    publisher_fixture.profile = Pubkey::find_program_address(&[b"cf-profile", publisher.as_ref()], &VAULT_ID).0;
    accounts.push((publisher_fixture.profile, Account::default()));
    let publisher_key = enroll_fixture(&mollusk, &mut accounts, &publisher_fixture).key;
    let key_epoch = u32::from_le_bytes(value(&accounts, publisher_fixture.profile).data[82..86].try_into().unwrap());
    let publish_with = |quote: u64, key: &ml_dsa::SigningKey<MlDsa44>| {
        let mut terms = [0u8; EPOCH_TERMS];
        for (i, n) in [start, end, quote, base].into_iter().enumerate() { terms[i * 8..i * 8 + 8].copy_from_slice(&n.to_le_bytes()); }
        terms[32..64].copy_from_slice(&root); terms[64..96].copy_from_slice(&[5; 32]);
        let message = EpochIntent { deployment: DEPLOYMENT, program: VAULT_ID.to_bytes(), publisher: publisher.to_bytes(),
            profile: publisher_fixture.profile.to_bytes(), market: f.market.to_bytes(), key_epoch, terms: &terms }.signing_bytes();
        let proof: Signature<MlDsa44> = key.sign(&message);
        Instruction::new_with_bytes(VAULT_ID, &[b"CFEPOCH1".as_slice(), &terms, proof.encode().as_slice()].concat(),
            vec![signer(publisher), ro(publisher_fixture.profile), rw(f.market), rw(epoch), ro(SYSTEM)])
    };
    let publish = publish_with(quote, &publisher_key);
    reject(&mollusk, &publish, &accounts); // Too early.
    mollusk.warp_to_slot(end + 32);
    let mut unauthorized = publish.clone(); unauthorized.accounts[0] = signer(holder.user);
    reject(&mollusk, &unauthorized, &accounts);
    // A valid Ed25519 publisher signature with a proof from any other ML-DSA key is refused.
    let intruder = ml_dsa::SigningKey::<MlDsa44>::from_seed(&ml_dsa::Seed::from([7; 32]));
    reject(&mollusk, &publish_with(quote, &intruder), &accounts);
    // Terms changed after signing are refused.
    let mut altered = publish.clone(); altered.data[8 + 24..8 + 32].copy_from_slice(&(quote - 1).to_le_bytes());
    reject(&mollusk, &altered, &accounts);
    let mut missing_profile = publish.clone(); missing_profile.accounts[1] = ro(holder.profile);
    reject(&mollusk, &missing_profile, &accounts);
    // Correctly signed but above the funded holder allocation.
    reject(&mollusk, &publish_with(quote + 1, &publisher_key), &accounts);
    checked(&mollusk, &publish, &mut accounts);
    reject(&mollusk, &publish, &accounts); // Immutable and non-overlapping.
    let mut claim_data = b"CFHOLD01".to_vec();
    for n in [end, quote, base] { claim_data.extend_from_slice(&n.to_le_bytes()); }
    claim_data.extend_from_slice(&sibling); claim_data.extend_from_slice(&sibling_level_two);
    let mut metas = f.claim_accounts(&holder, quote_dest); metas.extend([rw(epoch), rw(receipt)]);
    let claim = Instruction::new_with_bytes(VAULT_ID, &claim_data, metas);
    let mut forged = claim.clone(); forged.data[16] ^= 1;
    reject(&mollusk, &forged, &accounts);
    let mut wrong_epoch = claim.clone(); wrong_epoch.data[8..16].copy_from_slice(&(end + 1).to_le_bytes());
    reject(&mollusk, &wrong_epoch, &accounts);
    let mut bad_sibling = claim.clone(); bad_sibling.data[32] ^= 1;
    reject(&mollusk, &bad_sibling, &accounts);
    let mut wrong_destination = claim.clone(); wrong_destination.accounts[6] = rw(f.quote_user);
    reject(&mollusk, &wrong_destination, &accounts);
    // Base transfer happens first; a quote mint precision mismatch forces late CPI rollback.
    let mut failed_accounts = accounts.clone();
    let entry = failed_accounts.iter_mut().find(|(k, _)| *k == f.quote_mint).unwrap();
    entry.1.data[44] = 7;
    reject(&mollusk, &claim, &failed_accounts);
    let mut missing_accounts = accounts.clone();
    for key in [holder.held, quote_dest] {
        let account = &mut missing_accounts.iter_mut().find(|(k, _)| *k == key).unwrap().1;
        *account = Account { lamports: 1, ..Account::default() };
    }
    checked(&mollusk, &claim, &mut missing_accounts);
    assert_eq!(balance(&missing_accounts, holder.held), base);
    assert_eq!(f.quote_balance(&missing_accounts, quote_dest), quote);
    reject(&mollusk, &claim, &missing_accounts);
    checked(&mollusk, &claim, &mut accounts);
    assert_eq!(balance(&accounts, holder.held), base);
    assert_eq!(f.quote_balance(&accounts, quote_dest), quote);
    assert_eq!(&value(&accounts, receipt).data[..8], b"CFCLAIM1");
    reject(&mollusk, &claim, &accounts);
    assert_eq!(balance(&accounts, f.base_vault), sell.next.base + seed.surplus_base + allocate(sell.next.base_fees).protocol);
    assert_eq!(f.quote_balance(&accounts, f.quote_vault), sell.next.quote + allocate(sell.next.quote_fees).protocol + 1);
    // Protocol share: only the compiled treasury, only into its own active protected profile.
    let mut treasury = Fixture::new();
    treasury.user = Pubkey::new_from_array([73; 32]);
    treasury.profile = Pubkey::find_program_address(&[b"cf-profile", treasury.user.as_ref()], &VAULT_ID).0;
    treasury.mint = f.trader.mint;
    treasury.held = Pubkey::find_program_address(&[treasury.profile.as_ref(), TOKEN.as_ref(), treasury.mint.as_ref()], &ASSOCIATED_TOKEN).0;
    let treasury_quote = Pubkey::find_program_address(&[treasury.profile.as_ref(), QUOTE_TOKEN.as_ref(), f.quote_mint.as_ref()], &ASSOCIATED_TOKEN).0;
    accounts.extend([(treasury.user, Account { lamports: 10_000_000_000, ..Account::default() }), (treasury.profile, Account::default()),
        (treasury.permit(f.base_vault, treasury.held), Account::default()),
        (treasury.held, Account { lamports: 1, ..Account::default() }), (treasury_quote, Account { lamports: 1, ..Account::default() })]);
    let protocol = Instruction::new_with_bytes(VAULT_ID, &[b"CFPROT01".as_slice(), &[0u8; 16]].concat(), f.claim_accounts(&treasury, treasury_quote));
    reject(&mollusk, &protocol, &accounts); // The treasury has no active protected profile yet.
    let impostor = Instruction::new_with_bytes(VAULT_ID, &[b"CFPROT01".as_slice(), &[0u8; 16]].concat(), f.claim_accounts(&holder, quote_dest));
    reject(&mollusk, &impostor, &accounts);
    enroll_fixture(&mollusk, &mut accounts, &treasury);
    let mut redirected = protocol.clone(); redirected.accounts[6] = rw(quote_dest);
    reject(&mollusk, &redirected, &accounts);
    checked(&mollusk, &protocol, &mut accounts);
    assert_eq!(balance(&accounts, treasury.held), allocate(sell.next.base_fees).protocol);
    assert_eq!(f.quote_balance(&accounts, treasury_quote), allocate(sell.next.quote_fees).protocol);
    reject(&mollusk, &protocol, &accounts); // Stale paid counters.
    assert_eq!(balance(&accounts, f.base_vault), sell.next.base + seed.surplus_base);
    assert_eq!(f.quote_balance(&accounts, f.quote_vault), sell.next.quote + 1);
    eprintln!("native rewards settled creator, holder and protocol payouts in both assets; reserves intact");
}
