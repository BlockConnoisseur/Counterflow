//! Integer arithmetic shared by a future chain adapter. Real quote funds remain separate
//! from virtual pricing balances and fees. No token accounting or CPI is performed here.

use ethnum::U256;
pub mod fees;

pub const SCALE: u64 = 1_000_000;
pub const SUPPLY: u64 = 1_000_000_000 * SCALE;
const VIRTUAL_QUOTE: u64 = 5_000 * SCALE;
const INVARIANT: u128 = SUPPLY as u128 * VIRTUAL_QUOTE as u128;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    InvalidAmount,
    ReadyToGraduate,
    NotReady,
    OutOfInventory,
    Overflow,
    InvalidState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Buy,
    Sell,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Curve {
    sold: u64,
    quote: u64,
    fees: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Trade {
    pub input: u64,
    pub output: u64,
    pub fee: u64,
    pub fee_allocation: fees::Allocation,
    pub unspent: u64,
    pub next: Curve,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AmmSeed {
    pub base: u64,
    pub quote: u64,
    pub surplus_base: u64,
    pub accrued_fees: u64,
}

fn as_u64(amount: u128) -> Result<u64, Error> {
    u64::try_from(amount).map_err(|_| Error::Overflow)
}

fn reserve(sold: u64) -> Result<u64, Error> {
    let remaining = SUPPLY.checked_sub(sold).ok_or(Error::OutOfInventory)?;
    if remaining == 0 {
        return Err(Error::OutOfInventory);
    }
    as_u64(INVARIANT.div_ceil(u128::from(remaining)) - u128::from(VIRTUAL_QUOTE))
}

fn maximum_satisfying(
    mut low: u64,
    mut high: u64,
    predicate: impl Fn(u64) -> Result<bool, Error>,
) -> Result<u64, Error> {
    while low < high {
        let mid = low + (high - low).div_ceil(2);
        if predicate(mid)? {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    Ok(low)
}

pub fn graduation_quantity() -> u64 {
    // This predicate has no fallible arithmetic at the configured supply.
    maximum_satisfying(0, SUPPLY - 1, |sold| {
        Ok(u128::from(SUPPLY).pow(2) < 10 * u128::from(SUPPLY - sold).pow(2))
    })
    .expect("fixed graduation curve is representable")
        + 1
}

impl Curve {
    pub fn from_state(sold: u64, quote: u64, fees: u64) -> Result<Self, Error> {
        if sold > graduation_quantity() || reserve(sold)? != quote {
            return Err(Error::InvalidState);
        }
        Ok(Self { sold, quote, fees })
    }

    pub fn sold(self) -> u64 {
        self.sold
    }

    pub fn quote(self) -> u64 {
        self.quote
    }

    pub fn fees(self) -> u64 {
        self.fees
    }

    pub fn quote_trade(self, side: Side, amount: u64) -> Result<Trade, Error> {
        if amount == 0 {
            return Err(Error::InvalidAmount);
        }
        let target = graduation_quantity();
        if self.sold == target {
            return Err(Error::ReadyToGraduate);
        }
        match side {
            Side::Buy => {
                let sold = maximum_satisfying(self.sold, target, |candidate| {
                    let net = reserve(candidate)? - self.quote;
                    Ok(u128::from(net) + u128::from(fees::on_net_buy(net)?) <= u128::from(amount))
                })?;
                let quote = reserve(sold)?;
                let net = quote - self.quote;
                if sold == self.sold || net == 0 {
                    return Err(Error::InvalidAmount);
                }
                let fee = fees::on_net_buy(net)?;
                let (collected, fee_allocation) = fees::accrue(self.fees, fee)?;
                let input = net.checked_add(fee).ok_or(Error::Overflow)?;
                Ok(Trade {
                    input,
                    output: sold - self.sold,
                    fee,
                    fee_allocation,
                    unspent: amount - input,
                    next: Curve {
                        sold,
                        quote,
                        fees: collected,
                    },
                })
            }
            Side::Sell => {
                let sold = self.sold.checked_sub(amount).ok_or(Error::OutOfInventory)?;
                let quote = reserve(sold)?;
                let gross = self.quote - quote;
                let fee = fees::on_gross(gross);
                if gross <= fee {
                    return Err(Error::InvalidAmount);
                }
                let (collected, fee_allocation) = fees::accrue(self.fees, fee)?;
                Ok(Trade {
                    input: amount,
                    output: gross - fee,
                    fee,
                    fee_allocation,
                    unspent: 0,
                    next: Curve {
                        sold,
                        quote,
                        fees: collected,
                    },
                })
            }
        }
    }

    pub fn graduation_seed(self) -> Result<AmmSeed, Error> {
        if self.sold != graduation_quantity() {
            return Err(Error::NotReady);
        }
        let remaining = SUPPLY - self.sold;
        // This multiplication exceeds u128 in the flagship calibration.
        let numerator = U256::from(self.quote) * U256::from(u128::from(remaining).pow(2));
        let base = u64::try_from(numerator / U256::from(INVARIANT)).map_err(|_| Error::Overflow)?;
        if base == 0 || base > remaining {
            return Err(Error::OutOfInventory);
        }
        Ok(AmmSeed {
            base,
            quote: self.quote,
            surplus_base: remaining - base,
            accrued_fees: self.fees,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Amm {
    pub base: u64,
    pub quote: u64,
    pub base_fees: u64,
    pub quote_fees: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AmmTrade {
    pub input: u64,
    pub output: u64,
    pub fee: u64,
    pub fee_allocation: fees::Allocation,
    pub next: Amm,
}

impl Amm {
    pub fn quote_trade(self, side: Side, gross: u64) -> Result<AmmTrade, Error> {
        if self.base == 0 || self.quote == 0 {
            return Err(Error::InvalidState);
        }
        let fee = fees::on_gross(gross);
        if gross <= fee {
            return Err(Error::InvalidAmount);
        }

        let (input_reserve, output_reserve) = match side {
            Side::Buy => (self.quote, self.base),
            Side::Sell => (self.base, self.quote),
        };
        let net = gross - fee;
        let input_after = input_reserve.checked_add(net).ok_or(Error::Overflow)?;
        let output =
            as_u64(u128::from(output_reserve) * u128::from(net) / u128::from(input_after))?;
        if output == 0 || output >= output_reserve {
            return Err(Error::InvalidAmount);
        }
        let output_after = output_reserve - output;
        let (collected, fee_allocation) = fees::accrue(match side {
            Side::Buy => self.quote_fees,
            Side::Sell => self.base_fees,
        }, fee)?;
        let next = match side {
            Side::Buy => Self {
                base: output_after,
                quote: input_after,
                quote_fees: collected,
                ..self
            },
            Side::Sell => Self {
                base: input_after,
                quote: output_after,
                base_fees: collected,
                ..self
            },
        };
        Ok(AmmTrade {
            input: gross,
            output,
            fee,
            fee_allocation,
            next,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn baseline_reconciles_and_matches_the_reference_model() {
        let ready = Curve::default()
            .quote_trade(Side::Buy, 20_000 * SCALE)
            .unwrap()
            .next;
        let seed = ready.graduation_seed().unwrap();
        assert_eq!(seed.quote, 10_811_388_301);
        assert_eq!(seed.base, 216_227_766_019_998);
        assert_eq!(seed.accrued_fees, 164_640_431);
        assert_eq!(ready.sold + seed.base + seed.surplus_base, SUPPLY);
        assert_eq!(ready.quote_trade(Side::Buy, 1), Err(Error::ReadyToGraduate));
    }

    #[test]
    fn reversible_trade_sequences_reduce_quote_by_only_real_reserves_and_fees() {
        let mut curve = Curve::default();
        for amount in 1..250 {
            let buy = curve.quote_trade(Side::Buy, amount * SCALE).unwrap();
            let sell = buy.next.quote_trade(Side::Sell, buy.output).unwrap();
            assert_eq!(sell.next.quote, curve.quote);
            assert_eq!(sell.next.sold, curve.sold);
            assert_eq!(buy.input, sell.output + buy.fee + sell.fee);
            curve = sell.next;
        }
        assert_eq!(curve.quote, 0);
        assert_eq!(curve.graduation_seed(), Err(Error::NotReady));
    }

    #[test]
    fn amm_conserves_both_assets_and_keeps_fees_out_of_the_invariant() {
        let seed = Curve::default()
            .quote_trade(Side::Buy, 20_000 * SCALE)
            .unwrap()
            .next
            .graduation_seed()
            .unwrap();
        let mut amm = Amm {
            base: seed.base,
            quote: seed.quote,
            base_fees: 0,
            quote_fees: seed.accrued_fees,
        };
        let mut random = 429u64;
        for index in 0..512 {
            random = random
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1);
            let (side, amount) = if index % 2 == 0 {
                (Side::Buy, SCALE * (1 + random % 50))
            } else {
                (Side::Sell, SCALE * (100_000 + random % 900_000))
            };
            let fill = amm.quote_trade(side, amount).unwrap();
            let next = fill.next;
            assert!(
                u128::from(next.base) * u128::from(next.quote)
                    >= u128::from(amm.base) * u128::from(amm.quote)
            );
            match side {
                Side::Buy => {
                    assert_eq!(
                        next.quote + next.quote_fees,
                        amm.quote + amm.quote_fees + amount
                    );
                    assert_eq!(
                        next.base + next.base_fees + fill.output,
                        amm.base + amm.base_fees
                    );
                }
                Side::Sell => {
                    assert_eq!(
                        next.base + next.base_fees,
                        amm.base + amm.base_fees + amount
                    );
                    assert_eq!(
                        next.quote + next.quote_fees + fill.output,
                        amm.quote + amm.quote_fees
                    );
                }
            }
            amm = next;
        }
    }
}
