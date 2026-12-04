#!/usr/bin/env bash
set -euo pipefail

project_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
output_dir="${COUNTERFLOW_SBF_DIR:-$project_root/target/sbf-runtime}"
mkdir -p -- "$output_dir"
output_dir="$(cd -- "$output_dir" && pwd)"
cd -- "$project_root"

cargo-build-sbf --arch v3 --manifest-path programs/transfer-hook/Cargo.toml --sbf-out-dir "$output_dir" -- --locked
cargo-build-sbf --arch v3 --manifest-path programs/vault/Cargo.toml --sbf-out-dir "$output_dir" -- --locked
SBF_OUT_DIR="$output_dir" cargo test --locked --manifest-path tests/runtime/Cargo.toml -- --nocapture --test-threads=1
