//! Native fee arithmetic. Allocation totals are escrow liabilities, not claims.
use crate::Error;

pub const BPS: u64 = 10_000;
pub const TOTAL_BPS: u64 = 150;
pub const CREATOR_BPS: u64 = 30;
pub const HOLDER_BPS: u64 = 60;
pub const PROTOCOL_BPS: u64 = 60;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Allocation {
    pub creator: u64,
    pub holders: u64,
    pub protocol: u64,
}

pub fn on_gross(gross: u64) -> u64 {
    // Product fits u128 and TOTAL_BPS < BPS, so the result fits u64.
    (u128::from(gross) * u128::from(TOTAL_BPS)).div_ceil(u128::from(BPS)) as u64
}

pub fn on_net_buy(net: u64) -> Result<u64, Error> {
    let fee = (u128::from(net) * u128::from(TOTAL_BPS))
        .div_ceil(u128::from(BPS - TOTAL_BPS));
    let fee = u64::try_from(fee).map_err(|_| Error::Overflow)?;
    net.checked_add(fee).ok_or(Error::Overflow)?;
    Ok(fee)
}

/// Five-unit cycle P,H,P,H,C. Lifetime totals are monotone, conserved and
/// independent of trade partitioning. Future claims require separate paid counters.
pub fn allocate(collected: u64) -> Allocation {
    let cycles = collected / 5;
    let creator = cycles;
    let holders = cycles * 2 + (collected % 5) / 2;
    Allocation { creator, holders, protocol: collected - creator - holders }
}

pub fn accrue(collected: u64, fee: u64) -> Result<(u64, Allocation), Error> {
    let before = allocate(collected);
    let total = collected.checked_add(fee).ok_or(Error::Overflow)?;
    let after = allocate(total);
    Ok((total, Allocation {
        creator: after.creator - before.creator,
        holders: after.holders - before.holders,
        protocol: after.protocol - before.protocol,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn example_and_raw_unit_rounding_conserve_every_prefix() {
        assert_eq!(CREATOR_BPS + HOLDER_BPS + PROTOCOL_BPS, TOTAL_BPS);
        let fee = on_gross(1_000_000_000);
        assert_eq!(fee, 15_000_000);
        assert_eq!(allocate(fee), Allocation { creator: 3_000_000, holders: 6_000_000, protocol: 6_000_000 });
        let mut sum = Allocation::default();
        for total in 0..10_000 {
            let (next, delta) = accrue(total, 1).unwrap();
            assert_eq!(delta.creator + delta.holders + delta.protocol, 1);
            sum.creator += delta.creator;
            sum.holders += delta.holders;
            sum.protocol += delta.protocol;
            assert_eq!(sum, allocate(next));
            for (bucket, weight) in [(sum.creator, 1), (sum.holders, 2), (sum.protocol, 2)] {
                assert!((i128::from(bucket) * 5 - i128::from(next) * weight).abs() < 5);
            }
        }
    }

    #[test]
    fn net_buy_uses_the_minimum_gross_charge_and_checks_overflow() {
        for net in 0..20_000 {
            let fee = on_net_buy(net).unwrap();
            let gross = net + fee;
            assert_eq!(gross - on_gross(gross), net);
            if gross > 0 { assert!(gross - 1 - on_gross(gross - 1) < net); }
        }
        assert!(on_gross(u64::MAX) < u64::MAX);
        assert_eq!(on_net_buy(u64::MAX), Err(Error::Overflow));
        assert_eq!(accrue(u64::MAX, 1), Err(Error::Overflow));
        let allocation = allocate(u64::MAX);
        assert_eq!(allocation.creator + allocation.holders + allocation.protocol, u64::MAX);
    }

    #[test]
    fn allocation_is_independent_of_fee_partitioning() {
        let mut random = 961u64;
        let mut total = 0u64;
        let mut sum = Allocation::default();
        for _ in 0..2048 {
            random = random.wrapping_mul(6364136223846793005).wrapping_add(1);
            let fee = random % 1_000_000;
            let (next, delta) = accrue(total, fee).unwrap();
            assert_eq!(delta.creator + delta.holders + delta.protocol, fee);
            sum.creator += delta.creator;
            sum.holders += delta.holders;
            sum.protocol += delta.protocol;
            total = next;
        }
        assert_eq!(sum, allocate(total));
    }
}
