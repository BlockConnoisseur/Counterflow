use super::{
    HookedTransfer, check_profile, checked_hook_account, checked_hook_mint, commit_nonce, read_u64,
    verify_intent,
};
use counterflow_authorization::{Context, Operation, SIGNATURE_BYTES};
use counterflow_bonding_curve::{Amm, Curve, Error, SUPPLY, Side, fees::Allocation};
use counterflow_runtime_common::{MARKET_SEED, PROFILE_SEED, VAULT_ID, create_pda};
use solana_program::{
    account_info::AccountInfo, clock::Clock, entrypoint::ProgramResult, log::sol_log_data,
    program::invoke_signed, program_error::ProgramError, program_pack::Pack, pubkey::Pubkey,
    sysvar::Sysvar,
};
use spl_token_interface::{

    instruction::transfer_checked,
    state::{Account as QuoteAccount, AccountState, Mint as QuoteMint},
};

pub(super) const BASE_TOKEN: Pubkey = spl_token_2022_interface::ID;
pub(super) const QUOTE_TOKEN: Pubkey = spl_token_interface::ID;
const ASSOCIATED_TOKEN: Pubkey =
    solana_program::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
// v3 binds the creator to the mint authority and accounts for payouts independently.
const DOMAIN: &[u8; 8] = b"CFMKT004";
const MARKET_LEN: usize = 304;
pub(super) const DECIMALS: u8 = 6;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Phase {
    #[default]
    Curve,
    Amm,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Ledger {
    pub(super) phase: Phase,
    pub(super) sold: u64,
    pub(super) curve_quote: u64,
    pub(super) amm_base: u64,
    pub(super) amm_quote: u64,
    pub(super) quote_fees: u64,
    pub(super) base_fees: u64,
    pub(super) surplus_base: u64,
    pub(super) creator_quote_paid: u64,
    pub(super) creator_base_paid: u64,
    pub(super) holder_quote_paid: u64,
    pub(super) holder_base_paid: u64,
    pub(super) holder_quote_reserved: u64,
    pub(super) holder_base_reserved: u64,
    pub(super) epoch_end: u64,
    pub(super) protocol_quote_paid: u64,
    pub(super) protocol_base_paid: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Market {
    pub(super) creator: Pubkey,
    pub(super) base_mint: Pubkey,
    pub(super) quote_mint: Pubkey,
    pub(super) base_vault: Pubkey,
    pub(super) quote_vault: Pubkey,
    pub(super) ledger: Ledger,
}

#[derive(Clone, Copy, Debug)]
struct Fill {
    input: u64,
    output: u64,
    fee: u64,
    fee_allocation: Allocation,
    ledger: Ledger,
}

fn curve_error(error: Error) -> ProgramError {
    ProgramError::Custom(match error {
        Error::InvalidAmount => 101,
        Error::ReadyToGraduate => 102,
        Error::NotReady => 103,
        Error::OutOfInventory => 104,
        Error::Overflow => 105,
        Error::InvalidState => 106,
    })
}

impl Ledger {
    fn curve(self) -> Result<Curve, ProgramError> {
        Curve::from_state(self.sold, self.curve_quote, self.quote_fees).map_err(curve_error)
    }

    fn operation(self, side: Side) -> Operation {
        match (self.phase, side) {
            (Phase::Curve, Side::Buy) => Operation::CurveBuy,
            (Phase::Curve, Side::Sell) => Operation::CurveSell,
            (Phase::Amm, Side::Buy) => Operation::AmmBuy,
            (Phase::Amm, Side::Sell) => Operation::AmmSell,
        }
    }

    fn trade(self, side: Side, amount: u64) -> Result<Fill, ProgramError> {
        match self.phase {
            Phase::Curve => {
                let fill = self
                    .curve()?
                    .quote_trade(side, amount)
                    .map_err(curve_error)?;
                Ok(Fill {
                    input: fill.input,
                    output: fill.output,
                    fee: fill.fee,
                    fee_allocation: fill.fee_allocation,
                    ledger: Self {
                        sold: fill.next.sold(),
                        curve_quote: fill.next.quote(),
                        quote_fees: fill.next.fees(),
                        ..self
                    },
                })
            }
            Phase::Amm => {
                let amm = Amm {
                    base: self.amm_base,
                    quote: self.amm_quote,
                    base_fees: self.base_fees,
                    quote_fees: self.quote_fees,
                };
                let fill = amm.quote_trade(side, amount).map_err(curve_error)?;
                Ok(Fill {
                    input: fill.input,
                    output: fill.output,
                    fee: fill.fee,
                    fee_allocation: fill.fee_allocation,
                    ledger: Self {
                        amm_base: fill.next.base,
                        amm_quote: fill.next.quote,
                        base_fees: fill.next.base_fees,
                        quote_fees: fill.next.quote_fees,
                        ..self
                    },
                })
            }
        }
    }

    fn graduate(self) -> Result<Self, ProgramError> {
        if self.phase != Phase::Curve {
            return Err(curve_error(Error::InvalidState));
        }
        let seed = self.curve()?.graduation_seed().map_err(curve_error)?;
        Ok(Self {
            phase: Phase::Amm,
            curve_quote: 0,
            amm_base: seed.base,
            amm_quote: seed.quote,
            surplus_base: seed.surplus_base,
            ..self
        })
    }

    fn check_backing(self, actual_base: u64, actual_quote: u64) -> ProgramResult {
        let (base, quote) = match self.phase {
            Phase::Curve => (
                SUPPLY
                    .checked_sub(self.sold)
                    .ok_or(curve_error(Error::InvalidState))?,
                self.curve_quote,
            ),
            Phase::Amm => (
                self.amm_base
                    .checked_add(self.surplus_base)
                    .ok_or(curve_error(Error::Overflow))?,
                self.amm_quote,
            ),
        };
        let expected_base = base
            .checked_add(self.base_fees.checked_sub(self.creator_base_paid)
                .and_then(|n| n.checked_sub(self.holder_base_paid))
                .and_then(|n| n.checked_sub(self.protocol_base_paid)).ok_or(curve_error(Error::InvalidState))?)
            .ok_or(curve_error(Error::Overflow))?;
        let expected_quote = quote
            .checked_add(self.quote_fees.checked_sub(self.creator_quote_paid)
                .and_then(|n| n.checked_sub(self.holder_quote_paid))
                .and_then(|n| n.checked_sub(self.protocol_quote_paid)).ok_or(curve_error(Error::InvalidState))?)
            .ok_or(curve_error(Error::Overflow))?;
        if actual_base < expected_base || actual_quote < expected_quote {
            return Err(ProgramError::Custom(107));
        }
        Ok(())
    }
}

impl Market {
    pub(super) fn load(account: &AccountInfo<'_>) -> Result<Self, ProgramError> {
        if account.owner != &VAULT_ID || !account.is_writable {
            return Err(ProgramError::IncorrectProgramId);
        }
        let data = account.try_borrow_data()?;
        if data.len() != MARKET_LEN || &data[..8] != DOMAIN {
            return Err(ProgramError::InvalidAccountData);
        }
        let read_key = |offset: usize| -> Result<Pubkey, ProgramError> {
            Ok(Pubkey::new_from_array(
                data[offset..offset + 32]
                    .try_into()
                    .map_err(|_| ProgramError::InvalidAccountData)?,
            ))
        };
        let read_amount = |offset: usize| read_u64(&data[offset..offset + 8]);
        let phase = match read_amount(136)? {
            0 => Phase::Curve,
            1 => Phase::Amm,
            _ => return Err(ProgramError::InvalidAccountData),
        };
        Ok(Self {
            creator: read_key(200)?,
            base_mint: read_key(8)?,
            quote_mint: read_key(40)?,
            base_vault: read_key(72)?,
            quote_vault: read_key(104)?,
            ledger: Ledger {
                phase,
                sold: read_amount(144)?,
                curve_quote: read_amount(152)?,
                amm_base: read_amount(160)?,
                amm_quote: read_amount(168)?,
                quote_fees: read_amount(176)?,
                base_fees: read_amount(184)?,
                surplus_base: read_amount(192)?,
                creator_quote_paid: read_amount(232)?,
                creator_base_paid: read_amount(240)?,
                holder_quote_paid: read_amount(248)?,
                holder_base_paid: read_amount(256)?,
                holder_quote_reserved: read_amount(264)?,
                holder_base_reserved: read_amount(272)?,
                epoch_end: read_amount(280)?,
                protocol_quote_paid: read_amount(288)?,
                protocol_base_paid: read_amount(296)?,
            },
        })
    }

    pub(super) fn store(self, account: &AccountInfo<'_>) -> ProgramResult {
        let mut data = account.try_borrow_mut_data()?;
        if data.len() != MARKET_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        data[..8].copy_from_slice(DOMAIN);
        for (chunk, key) in data[8..136].chunks_exact_mut(32).zip([
            self.base_mint,
            self.quote_mint,
            self.base_vault,
            self.quote_vault,
        ]) {
            chunk.copy_from_slice(key.as_ref());
        }
        let ledger = self.ledger;
        for (chunk, field) in data[136..200].chunks_exact_mut(8).zip([
            u64::from(ledger.phase == Phase::Amm),
            ledger.sold,
            ledger.curve_quote,
            ledger.amm_base,
            ledger.amm_quote,
            ledger.quote_fees,
            ledger.base_fees,
            ledger.surplus_base,
        ]) {
            chunk.copy_from_slice(&field.to_le_bytes());
        }
        data[200..232].copy_from_slice(self.creator.as_ref());
        for (chunk, field) in data[232..].chunks_exact_mut(8).zip([
            ledger.creator_quote_paid, ledger.creator_base_paid,
            ledger.holder_quote_paid, ledger.holder_base_paid,
            ledger.holder_quote_reserved, ledger.holder_base_reserved, ledger.epoch_end,
            ledger.protocol_quote_paid, ledger.protocol_base_paid,
        ]) { chunk.copy_from_slice(&field.to_le_bytes()); }
        Ok(())
    }

    pub(super) fn validate_vaults(
        self,
        market: &Pubkey,
        base_vault: &AccountInfo<'_>,
        quote_vault: &AccountInfo<'_>,
    ) -> Result<(u64, u64), ProgramError> {
        if self.base_vault != *base_vault.key || self.quote_vault != *quote_vault.key {
            return Err(ProgramError::InvalidAccountData);
        }
        let base = checked_hook_account(base_vault, &self.base_mint)?;
        let quote = quote_account(quote_vault, &self.quote_mint)?;
        if base.owner != *market
            || quote.owner != *market
            || base.delegate.is_some()
            || quote.delegate.is_some()
            || base.close_authority.is_some()
            || quote.close_authority.is_some()
            || base.is_native.is_some()
            || quote.is_native.is_some()
        {
            return Err(ProgramError::InvalidAccountData);
        }
        self.ledger.check_backing(base.amount, quote.amount)?;
        Ok((base.amount, quote.amount))
    }
}

pub(super) fn quote_account(info: &AccountInfo<'_>, mint: &Pubkey) -> Result<QuoteAccount, ProgramError> {
    if info.owner != &QUOTE_TOKEN {
        return Err(ProgramError::IncorrectProgramId);
    }
    let state = QuoteAccount::unpack(&info.try_borrow_data()?)?;
    if state.mint != *mint || state.state != AccountState::Initialized || state.is_native.is_some()
    {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(state)
}

pub(super) fn market_address(base: &Pubkey, quote: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[MARKET_SEED, base.as_ref(), quote.as_ref()], &VAULT_ID)
}

pub(super) fn associated_token(owner: &Pubkey, mint: &Pubkey, program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[owner.as_ref(), program.as_ref(), mint.as_ref()],
        &ASSOCIATED_TOKEN,
    )
    .0
}

pub(super) fn initialize(accounts: &[AccountInfo<'_>]) -> ProgramResult {
    let [
        payer,
        market,
        base_mint,
        quote_mint,
        base_vault,
        quote_vault,
        base_token,
        system,
    ] = accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let (address, bump) = market_address(base_mint.key, quote_mint.key);
    if market.key != &address
        || *base_vault.key != associated_token(market.key, base_mint.key, &BASE_TOKEN)
        || *quote_vault.key != associated_token(market.key, quote_mint.key, &QUOTE_TOKEN)
    {
        return Err(ProgramError::InvalidSeeds);
    }
    if quote_mint.owner != &QUOTE_TOKEN {
        return Err(ProgramError::IncorrectProgramId);
    }
    let base = checked_hook_mint(base_mint)?;
    let quote = QuoteMint::unpack(&quote_mint.try_borrow_data()?)?;
    if base.decimals != DECIMALS
        || quote.decimals != DECIMALS
        || base.supply != SUPPLY
        || base.mint_authority != solana_program::program_option::COption::Some(*payer.key)
        || !payer.is_signer || !base_mint.is_writable
        || base_token.key != &BASE_TOKEN || !base_token.executable
    {
        return Err(ProgramError::InvalidAccountData);
    }
    let state = Market {
        creator: *payer.key,
        base_mint: *base_mint.key,
        quote_mint: *quote_mint.key,
        base_vault: *base_vault.key,
        quote_vault: *quote_vault.key,
        ledger: Ledger { epoch_end: Clock::get()?.slot, ..Ledger::default() },
    };
    // Unsolicited deposits cannot block initialization or become priced reserve.
    state.validate_vaults(market.key, base_vault, quote_vault)?;
    create_pda(
        payer,
        market,
        system,
        &VAULT_ID,
        MARKET_LEN,
        &[
            MARKET_SEED,
            base_mint.key.as_ref(),
            quote_mint.key.as_ref(),
            &[bump],
        ],
    )?;
    // Bind the actual issuer before revoking mint authority in this same atomic instruction.
    let revoke = spl_token_2022_interface::instruction::set_authority(
        &BASE_TOKEN, base_mint.key, None,
        spl_token_2022_interface::instruction::AuthorityType::MintTokens, payer.key, &[],
    )?;
    solana_program::program::invoke(&revoke, &[base_mint.clone(), payer.clone(), base_token.clone()])?;
    state.store(market)
}

pub(super) fn graduate(accounts: &[AccountInfo<'_>]) -> ProgramResult {
    let [market, base_mint, base_vault, quote_vault] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let mut state = Market::load(market)?;
    if state.base_mint != *base_mint.key
        || market_address(&state.base_mint, &state.quote_mint).0 != *market.key
    {
        return Err(ProgramError::InvalidSeeds);
    }
    checked_hook_mint(base_mint)?;
    let (base, quote) = state.validate_vaults(market.key, base_vault, quote_vault)?;
    state.ledger = state.ledger.graduate()?;
    state.ledger.check_backing(base, quote)?;
    state.store(market)?;
    sol_log_data(&[
        b"CF_MIGRATE_1",
        market.key.as_ref(),
        &state.ledger.amm_base.to_le_bytes(),
        &state.ledger.amm_quote.to_le_bytes(),
        &state.ledger.surplus_base.to_le_bytes(),
    ]);
    Ok(())
}

#[inline(never)]
pub(super) fn swap(accounts: &[AccountInfo<'_>], args: &[u8]) -> ProgramResult {
    let [
        owner,
        profile,
        market,
        base_mint,
        quote_mint,
        base_user,
        quote_user,
        base_vault,
        quote_vault,
        permit,
        extra,
        policy,
        hook,
        vault_program,
        base_token,
        quote_token,
        system,
    ] = accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if args.len() != 41 + SIGNATURE_BYTES
        || base_user.key == base_vault.key
        || quote_user.key == quote_vault.key
    {
        return Err(ProgramError::InvalidInstructionData);
    }
    let side = match args[0] {
        0 => Side::Buy,
        1 => Side::Sell,
        _ => return Err(ProgramError::InvalidInstructionData),
    };
    let profile_bump = check_profile(owner, profile)?;
    let mut state = Market::load(market)?;
    let (address, market_bump) = market_address(base_mint.key, quote_mint.key);
    if market.key != &address
        || state.base_mint != *base_mint.key
        || state.quote_mint != *quote_mint.key
    {
        return Err(ProgramError::InvalidSeeds);
    }
    if quote_token.key != &QUOTE_TOKEN
        || !quote_token.executable
        || quote_mint.owner != &QUOTE_TOKEN
    {
        return Err(ProgramError::IncorrectProgramId);
    }
    let base = checked_hook_mint(base_mint)?;
    let user_base = checked_hook_account(base_user, base_mint.key)?;
    let user_quote = quote_account(quote_user, quote_mint.key)?;
    let (base_before, quote_before) = state.validate_vaults(market.key, base_vault, quote_vault)?;
    if (user_base.owner != *owner.key && user_base.owner != *profile.key)
        || (user_quote.owner != *owner.key && user_quote.owner != *profile.key)
    {
        return Err(ProgramError::IllegalOwner);
    }

    let budget = read_u64(&args[1..9])?;
    let minimum = read_u64(&args[9..17])?;
    let fee_cap = read_u64(&args[17..25])?;
    let nonce = read_u64(&args[25..33])?;
    let expiry = read_u64(&args[33..41])?;
    let fill = state.ledger.trade(side, budget)?;
    if minimum == 0 || fill.output < minimum || fill.fee > fee_cap || fill.input > budget {
        return Err(ProgramError::Custom(108));
    }
    let (input, output, input_mint, output_mint) = match side {
        Side::Buy => (quote_user, base_user, quote_mint, base_mint),
        Side::Sell => (base_user, quote_user, base_mint, quote_mint),
    };
    let next_nonce = verify_intent(
        profile,
        Context {
            operation: state.ledger.operation(side),
            deployment: [0; 32],
            program: VAULT_ID.to_bytes(),
            owner: owner.key.to_bytes(),
            profile: profile.key.to_bytes(),
            source: input.key.to_bytes(),
            destination: output.key.to_bytes(),
            input_mint: input_mint.key.to_bytes(),
            output_mint: output_mint.key.to_bytes(),
            market: market.key.to_bytes(),
            epoch: 0,
            nonce,
            expiry_slot: expiry,
            max_input: budget,
            min_output: minimum,
            max_fee: fee_cap,
        },
        Clock::get()?.slot,
        &args[41..],
    )?;
    let market_seeds = [
        MARKET_SEED,
        base_mint.key.as_ref(),
        quote_mint.key.as_ref(),
        &[market_bump],
    ];
    let profile_seeds = [PROFILE_SEED, owner.key.as_ref(), &[profile_bump]];
    let signers: &[&[&[u8]]] = &[&market_seeds, &profile_seeds];
    let (
        base_source,
        base_destination,
        base_authority,
        base_amount,
        quote_source,
        quote_destination,
        quote_authority,
        quote_amount,
    ) = match side {
        Side::Buy => (
            base_vault,
            base_user,
            market,
            fill.output,
            quote_user,
            quote_vault,
            if user_quote.owner == *profile.key {
                profile
            } else {
                owner
            },
            fill.input,
        ),
        Side::Sell => (
            base_user,
            base_vault,
            if user_base.owner == *profile.key {
                profile
            } else {
                owner
            },
            fill.input,
            quote_vault,
            quote_user,
            market,
            fill.output,
        ),
    };

    // Deliberately put the base CPI first. A later quote failure must roll back the transfer and permit.
    HookedTransfer {
        payer: owner,
        source: base_source,
        mint: base_mint,
        destination: base_destination,
        authority: base_authority,
        permit,
        extra,
        policy,
        hook,
        vault: vault_program,
        token: base_token,
        system,
    }
    .execute(base_amount, base.decimals, expiry, signers)?;
    let quote_ix = transfer_checked(
        quote_token.key,
        quote_source.key,
        quote_mint.key,
        quote_destination.key,
        quote_authority.key,
        &[],
        quote_amount,
        DECIMALS,
    )?;
    invoke_signed(
        &quote_ix,
        &[
            quote_source.clone(),
            quote_mint.clone(),
            quote_destination.clone(),
            quote_authority.clone(),
            quote_token.clone(),
        ],
        signers,
    )?;

    state.ledger = fill.ledger;
    let (base_after, quote_after) = state.validate_vaults(market.key, base_vault, quote_vault)?;
    let user_base_after = checked_hook_account(base_user, base_mint.key)?.amount;
    let user_quote_after = quote_account(quote_user, quote_mint.key)?.amount;
    let deltas = match side {
        Side::Buy => [
            base_before.checked_sub(base_after),
            user_base_after.checked_sub(user_base.amount),
            quote_after.checked_sub(quote_before),
            user_quote.amount.checked_sub(user_quote_after),
        ],
        Side::Sell => [
            base_after.checked_sub(base_before),
            user_base.amount.checked_sub(user_base_after),
            quote_before.checked_sub(quote_after),
            user_quote_after.checked_sub(user_quote.amount),
        ],
    };
    if deltas
        != [
            Some(base_amount),
            Some(base_amount),
            Some(quote_amount),
            Some(quote_amount),
        ]
    {
        return Err(ProgramError::Custom(109));
    }

    state.store(market)?;
    commit_nonce(profile, next_nonce)?;
    sol_log_data(&[
        b"CF_SWAP_2",
        market.key.as_ref(),
        owner.key.as_ref(),
        &[state.ledger.operation(side) as u8],
        &fill.input.to_le_bytes(),
        &fill.output.to_le_bytes(),
        &fill.fee.to_le_bytes(),
        &nonce.to_le_bytes(),
        &fill.fee_allocation.creator.to_le_bytes(),
        &fill.fee_allocation.holders.to_le_bytes(),
        &fill.fee_allocation.protocol.to_le_bytes(),
    ]);
    Ok(())
}
