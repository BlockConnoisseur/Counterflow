use counterflow_bonding_curve::{Amm, Curve, Side, SCALE};

fn side_name(side: Side) -> &'static str { if side == Side::Buy { "buy" } else { "sell" } }

fn main() {
    let mut curve = Curve::default();
    let mut seed = 581u64;
    let mut held = 0u64;
    for i in 0..65 {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        let side = if i % 3 == 2 { Side::Sell } else { Side::Buy };
        let amount = if i == 64 { 20_000 * SCALE } else if side == Side::Sell { held / 3 } else { (10 + seed % 50) * SCALE };
        let fill = curve.quote_trade(side, amount).unwrap();
        held = if side == Side::Buy { held + fill.output } else { held - fill.input };
        curve = fill.next;
        let a = fill.fee_allocation;
        println!("{},{},{},{},{},{},{},{},{},{},{},{},0,0,0,0", side_name(side), amount,
            fill.input, fill.output, fill.fee, fill.unspent, a.creator, a.holders, a.protocol,
            curve.sold(), curve.quote(), curve.fees());
    }
    let initial = curve.graduation_seed().unwrap();
    println!("graduate");
    let mut amm = Amm { base: initial.base, quote: initial.quote, base_fees: 0, quote_fees: initial.accrued_fees };
    for i in 0..256 {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        let side = if i % 2 == 0 { Side::Buy } else { Side::Sell };
        let amount = if side == Side::Buy { (1 + seed % 10) * SCALE } else { held / 100 };
        let fill = amm.quote_trade(side, amount).unwrap();
        held = if side == Side::Buy { held + fill.output } else { held - fill.input };
        amm = fill.next;
        let a = fill.fee_allocation;
        println!("{},{},{},{},{},0,{},{},{},{},0,{},{},{},{},{}", side_name(side), amount,
            fill.input, fill.output, fill.fee, a.creator, a.holders, a.protocol, curve.sold(),
            amm.quote_fees, amm.base, amm.quote, amm.base_fees, initial.surplus_base);
    }
}
