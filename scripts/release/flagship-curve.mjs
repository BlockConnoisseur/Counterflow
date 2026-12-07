// Translates the flagship's $30,000 market-cap migration target (CF-29) into the quote-raised
// threshold a Meteora bonding curve measures. Derived, single-segment constant-product curve:
//   price P = market cap / supply;  liquidity L between sqrt(P0) and sqrt(P1)
//   base sold on the curve   B = L (1/sqrt(P0) - 1/sqrt(P1))
//   quote raised             Q = L (sqrt(P1) - sqrt(P0)) = B * sqrt(P0 * P1)
//   base paired at migration = Q / P1 = B * sqrt(P0 / P1)
// With the whole supply split between the curve and migration liquidity, B = S / (1 + sqrt(P0/P1)).
// Confirm against Meteora's own builder (buildCurveWithMarketCap) and fee schedule before configuring:
// trading and migration fees move the real threshold.
//
//   node scripts/release/flagship-curve.mjs --quote-usd 1 [--initial-mc 5000] [--migration-mc 30000] [--supply 1000000000]
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  'quote-usd': { type: 'string' }, 'initial-mc': { type: 'string', default: '5000' },
  'migration-mc': { type: 'string', default: '30000' }, supply: { type: 'string', default: '1000000000' },
} });
const quoteUsd = Number(values['quote-usd']), m0 = Number(values['initial-mc']), m1 = Number(values['migration-mc']), supply = Number(values.supply);
if (!(quoteUsd > 0) || !(m0 > 0) || !(m1 > m0) || !(supply > 0)) throw new Error('Pass --quote-usd > 0 and initial-mc < migration-mc (USD).');

export function flagshipCurve({ supply, initialMarketCap, migrationMarketCap, quoteUsd }) {
  const p0 = initialMarketCap / supply, p1 = migrationMarketCap / supply;
  const baseOnCurve = supply / (1 + Math.sqrt(p0 / p1));
  const quoteRaisedUsd = baseOnCurve * Math.sqrt(p0 * p1);
  return {
    supply, initialMarketCapUsd: initialMarketCap, migrationMarketCapUsd: migrationMarketCap,
    startPriceUsd: p0, migrationPriceUsd: p1,
    baseSoldOnCurve: Math.round(baseOnCurve), baseForMigrationLiquidity: Math.round(supply - baseOnCurve),
    percentSupplyOnCurve: +(100 * baseOnCurve / supply).toFixed(2),
    quoteRaisedUsd: +quoteRaisedUsd.toFixed(2), quoteRaisedInQuote: +(quoteRaisedUsd / quoteUsd).toFixed(6),
    quoteUsdAtConfiguration: quoteUsd,
  };
}
console.log(JSON.stringify(flagshipCurve({ supply, initialMarketCap: m0, migrationMarketCap: m1, quoteUsd }), null, 2));
