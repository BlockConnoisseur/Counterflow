#!/usr/bin/env bash
# Reproducible connected rehearsal on Linux (Ubuntu 22.04+/WSL2/GitHub-hosted runner).
# 1. Installs the pinned official Agave release (SHA-256 verified) unless AGAVE_BIN is supplied.
# 2. Generates a throwaway reward-publisher key, builds the vault with that key compiled in
#    (never the public fixture) and the transfer hook, both SBPFv3 with locked dependencies.
# 3. Starts a loopback-only solana-test-validator with both ELFs at their program IDs.
# 4. Runs tests/connected/native-flow.test.mjs and writes evidence under target/connected/.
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

cargo-build-sbf --tools-version "$PLATFORM_TOOLS" --arch v3 --manifest-path programs/transfer-hook/Cargo.toml --sbf-out-dir "$run/sbf" -- --locked
cargo-build-sbf --tools-version "$PLATFORM_TOOLS" --arch v3 --manifest-path programs/vault/Cargo.toml --sbf-out-dir "$run/sbf" -- --locked
sha256sum "$run/sbf/"*.so | tee "$run/program-hashes.txt"

solana-test-validator --reset --quiet --ledger "$run/ledger" --bind-address 127.0.0.1 --rpc-port "$RPC_PORT" \
  --faucet-port "$((RPC_PORT + 1))" --dynamic-port-range "$((RPC_PORT + 10))-$((RPC_PORT + 40))" \
  --bpf-program "$VAULT_ID" "$run/sbf/counterflow_vault.so" \
  --bpf-program "$HOOK_ID" "$run/sbf/counterflow_transfer_hook.so" \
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

export COUNTERFLOW_RPC="$rpc" COUNTERFLOW_PUBLISHER_KEYPAIR="$publisher" COUNTERFLOW_TREASURY_KEYPAIR="$treasury" COUNTERFLOW_EVIDENCE="$run/evidence.json"
# Sequential: the indexer check consumes the flow's evidence and finalized blocks.
node --test --test-reporter=spec tests/connected/native-flow.test.mjs 2>&1 | tee "$run/connected.log"
[[ "${PIPESTATUS[0]}" -eq 0 ]] || exit 1
node --test --test-reporter=spec tests/connected/indexer.test.mjs 2>&1 | tee -a "$run/connected.log"
exit "${PIPESTATUS[0]}"
