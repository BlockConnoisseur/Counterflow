#!/usr/bin/env bash
# Reproducible connected rehearsal on Linux (Ubuntu 22.04+/WSL2/GitHub-hosted runner).
# 1. Installs the pinned official Agave release (SHA-256 verified) unless AGAVE_BIN is supplied.
# 2. Generates a throwaway reward-publisher key, builds the vault with that key compiled in
#    (never the public fixture) and the transfer hook, both SBPFv3 with locked dependencies.
# 3. Starts a loopback-only solana-test-validator with both ELFs at their program IDs; the hook is
#    upgradeable only through vault governance (ML-DSA proposal, timelock, exact buffer).
# 4. Runs the native flow, the finalized indexer check, then the governed upgrade; evidence goes to target/connected/.
set -euo pipefail

AGAVE_VERSION="${AGAVE_VERSION:-v4.3.2}"
AGAVE_SHA256="${AGAVE_SHA256:-5c9599d7fa397375df69d58e8d4f550ee45463dd6d1ecad9e5a1f053ce8e0933}"
PLATFORM_TOOLS="${PLATFORM_TOOLS:-v1.57}"
RPC_PORT="${RPC_PORT:-18899}"
VAULT_ID=5oEzAP4izB65uRm2yDAEf9oALGwHpWkDfyKb8zBY3euC
HOOK_ID=5sAHJgXjaUPK3X1YQWV9x2ZvaS9VVaS3ENzFCNE8nzDu

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
run="$root/target/connected"
rm -rf -- "$run/ledger"; mkdir -p -- "$run/sbf" "$run/tools"
cd -- "$root"

if [[ -z "${AGAVE_BIN:-}" ]]; then
  archive="$run/tools/solana-release-$AGAVE_VERSION.tar.bz2"
  if [[ ! -f "$archive" ]]; then
    curl -fsSL --retry 3 -o "$archive.part" \
      "https://github.com/anza-xyz/agave/releases/download/$AGAVE_VERSION/solana-release-x86_64-unknown-linux-gnu.tar.bz2"
    mv -- "$archive.part" "$archive"
  fi
  echo "$AGAVE_SHA256  $archive" | sha256sum -c -
  tar -xjf "$archive" -C "$run/tools"
  AGAVE_BIN="$run/tools/solana-release/bin"
fi
export PATH="$AGAVE_BIN:$PATH"
solana-test-validator --version | tee "$run/validator-version.txt"

publisher="$run/publisher.json"
solana-keygen new --no-bip39-passphrase --silent --force -o "$publisher" >/dev/null
COUNTERFLOW_REWARD_PUBLISHER="$(solana-keygen pubkey "$publisher")"
export COUNTERFLOW_REWARD_PUBLISHER
echo "test reward publisher: $COUNTERFLOW_REWARD_PUBLISHER (throwaway, local only)"
treasury="$run/treasury.json"
solana-keygen new --no-bip39-passphrase --silent --force -o "$treasury" >/dev/null
COUNTERFLOW_PROTOCOL_TREASURY="$(solana-keygen pubkey "$treasury")"
export COUNTERFLOW_PROTOCOL_TREASURY
echo "test protocol treasury: $COUNTERFLOW_PROTOCOL_TREASURY (throwaway, local only)"
# Multisig governance as in a production release: three governors, two approvals.
governors=""
for n in 1 2 3; do
  solana-keygen new --no-bip39-passphrase --silent --force -o "$run/governor-$n.json" >/dev/null
  key="$(solana-keygen pubkey "$run/governor-$n.json")"
  if [[ $n -eq 1 ]]; then export COUNTERFLOW_UPGRADE_GOVERNOR="$key"; else export "COUNTERFLOW_UPGRADE_GOVERNOR_$n=$key"; fi
  governors="${governors:+$governors,}$run/governor-$n.json"
  echo "test upgrade governor $n: $key (throwaway, local only)"
done
export COUNTERFLOW_UPGRADE_THRESHOLD=2

cargo-build-sbf --tools-version "$PLATFORM_TOOLS" --arch v3 --manifest-path programs/transfer-hook/Cargo.toml --sbf-out-dir "$run/sbf" -- --locked
cargo-build-sbf --tools-version "$PLATFORM_TOOLS" --arch v3 --manifest-path programs/vault/Cargo.toml --sbf-out-dir "$run/sbf" -- --locked
sha256sum "$run/sbf/"*.so | tee "$run/program-hashes.txt"

# The hook's upgrade authority is the vault's governance PDA, as in a governed release.
governance="$(node --input-type=module -e "import { address, getProgramDerivedAddress } from '@solana/kit';
const [pda] = await getProgramDerivedAddress({ programAddress: address('$VAULT_ID'), seeds: [new TextEncoder().encode('cf-upgrade-authority')] });
console.log(pda);")"
echo "governance upgrade authority: $governance"

solana-test-validator --reset --quiet --ledger "$run/ledger" --bind-address 127.0.0.1 --rpc-port "$RPC_PORT" \
  --faucet-port "$((RPC_PORT + 1))" --dynamic-port-range "$((RPC_PORT + 10))-$((RPC_PORT + 40))" \
  --upgradeable-program "$VAULT_ID" "$run/sbf/counterflow_vault.so" "$governance" \
  --upgradeable-program "$HOOK_ID" "$run/sbf/counterflow_transfer_hook.so" "$governance" \
  > "$run/validator.log" 2>&1 &
validator=$!
trap 'kill "$validator" 2>/dev/null || true; wait "$validator" 2>/dev/null || true' EXIT

rpc="http://127.0.0.1:$RPC_PORT/"
for _ in $(seq 1 120); do
  if curl -fs "$rpc" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"ok"'; then break; fi
  kill -0 "$validator" 2>/dev/null || { cat "$run/validator.log"; echo "validator exited" >&2; exit 1; }
  sleep 1
done
solana -u "$rpc" feature status txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL | tee "$run/feature-tx-v1.txt"
grep -q "active" "$run/feature-tx-v1.txt" || { echo "Transaction V1 is not active on this validator" >&2; exit 1; }

# Buffers handed to the governance PDA. After that, nobody can rewrite them.
# - the hook's ELF padded with 20 KiB, so the upgrade has to grow the program first;
# - the vault's own ELF, so governance upgrades the very program that runs it.
payer="$run/buffer-payer.json"
solana-keygen new --no-bip39-passphrase --silent --force -o "$payer" >/dev/null
for _ in 1 2 3; do solana -u "$rpc" airdrop 10 "$payer" >/dev/null; done
cp "$run/sbf/counterflow_transfer_hook.so" "$run/hook-grown.so"
head -c 20480 /dev/zero >> "$run/hook-grown.so"
governed_buffer() {
  local id
  id="$(solana -u "$rpc" -k "$payer" program write-buffer "$1" --output json | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).buffer))")"
  solana -u "$rpc" -k "$payer" program set-buffer-authority "$id" --new-buffer-authority "$governance" >/dev/null
  echo "$id"
}
buffer="$(governed_buffer "$run/hook-grown.so")"
vault_buffer="$(governed_buffer "$run/sbf/counterflow_vault.so")"
cancel_buffer="$(governed_buffer "$run/sbf/counterflow_transfer_hook.so")"
echo "governed upgrade buffers: hook $buffer, vault $vault_buffer, to be vetoed $cancel_buffer"
# One identity file, so the second governance run reuses the governors' enrolled ML-DSA keys.
export COUNTERFLOW_GOVERNOR_KEYPAIRS="$governors" COUNTERFLOW_UPGRADE_BUFFER="$buffer" COUNTERFLOW_IDENTITY_STATE="$run/governance-identity.json"
export COUNTERFLOW_RPC="$rpc" COUNTERFLOW_PUBLISHER_KEYPAIR="$publisher" COUNTERFLOW_TREASURY_KEYPAIR="$treasury" COUNTERFLOW_EVIDENCE="$run/evidence.json"
# Sequential: the indexer check consumes the flow's evidence and finalized blocks.
node --test --test-reporter=spec tests/connected/native-flow.test.mjs 2>&1 | tee "$run/connected.log"
[[ "${PIPESTATUS[0]}" -eq 0 ]] || exit 1
node --test --test-reporter=spec tests/connected/indexer.test.mjs 2>&1 | tee -a "$run/connected.log"
[[ "${PIPESTATUS[0]}" -eq 0 ]] || exit 1
# Last: a governed upgrade changes program code, which ends the indexer's archive range.
# First the hook, to a larger ELF, with a second proposal vetoed and its buffer rent returned.
COUNTERFLOW_EXPECT_GROWTH=1 COUNTERFLOW_CANCEL_BUFFER="$cancel_buffer" COUNTERFLOW_GOVERNANCE_EVIDENCE="$run/governance.json" \
  node --test --test-reporter=spec tests/connected/governance.test.mjs 2>&1 | tee -a "$run/connected.log"
[[ "${PIPESTATUS[0]}" -eq 0 ]] || exit 1
# Then the vault upgrades itself through the same 2-of-3 proposal, approval and timelock.
COUNTERFLOW_UPGRADE_TARGET=vault COUNTERFLOW_UPGRADE_BUFFER="$vault_buffer" COUNTERFLOW_GOVERNANCE_EVIDENCE="$run/governance-vault.json" \
  node --test --test-reporter=spec tests/connected/governance.test.mjs 2>&1 | tee -a "$run/connected.log"
exit "${PIPESTATUS[0]}"
