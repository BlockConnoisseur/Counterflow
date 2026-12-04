import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { initialCurve, swap, graduate } from '../../packages/protocol/curve.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const output = execFileSync('cargo', ['run', '--quiet', '--locked', '--manifest-path',
  'programs/bonding-curve/Cargo.toml', '--example', 'fee_vectors'], { cwd: root, encoding: 'utf8', timeout: 60_000 });
let state = initialCurve(), trades = 0;
for (const line of output.trim().split(/\r?\n/)) {
  if (line === 'graduate') { state = graduate(state); continue; }
  const [side, ...values] = line.split(',');
  const [amount, input, output, fee, unspent, creator, holders, protocol, sold, reserve, fees,
    ammBase, ammQuote, baseFees, unallocatedBase] = values.map(BigInt);
  const fill = swap(state, side, amount);
  assert.deepEqual({ input: fill.input, output: fill.output, fee: fill.fee, unspent: fill.unspent,
    ...fill.feeAllocation }, { input, output, fee, unspent, creator, holders, protocol }, `Trade ${trades}`);
  state = fill.next;
  assert.deepEqual(state, { ...state, sold, reserve, fees, ammBase, ammQuote, baseFees, unallocatedBase }, `State ${trades}`);
  trades++;
}
assert.equal(trades, 321);
assert.equal(state.phase, 'amm');
process.stdout.write(`Rust/TypeScript parity passed: ${trades} trades, both phases/sides, allocations and graduation.\n`);
