#!/usr/bin/env bash
# Start, restart or stop the loopback solana-test-validator used by run-connected-validator.sh.
#   start    launch on the existing ledger (a fresh ledger directory gets a new genesis), wait for health
#   restart  stop (admin-RPC exit if an agave-validator client is on PATH, else SIGTERM; the log records which), then start on the same ledger
#   stop     SIGTERM and wait
# A SIGKILL'd single-node test validator was observed to serve account state older than its own
# signature history after restart (CI runs 47726499745, 47727121403), so hard-kill is not used as a
# gate: cluster finality does not depend on one node's local durability.
# Required environment: CONNECTED_RUN (run directory with sbf/ and ledger/), RPC_PORT, AGAVE_BIN on PATH.
set -euo pipefail

VAULT_ID=5oEzAP4izB65uRm2yDAEf9oALGwHpWkDfyKb8zBY3euC
HOOK_ID=5sAHJgXjaUPK3X1YQWV9x2ZvaS9VVaS3ENzFCNE8nzDu
run="${CONNECTED_RUN:?CONNECTED_RUN is required}"
port="${RPC_PORT:?RPC_PORT is required}"
pidfile="$run/validator.pid"
rpc="http://127.0.0.1:$port/"

healthy() { curl -fs "$rpc" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' 2>/dev/null | grep -q '"ok"'; }
running() { [[ -f "$pidfile" ]] && kill -0 "$(cat "$pidfile")" 2>/dev/null; }
wait_gone() {
  local pid="$1"
  for _ in $(seq 1 120); do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.5; done
  echo "validator $pid did not exit" >&2; return 1
}

case "${1:-}" in
  start)
    if running; then echo "validator already running" >&2; exit 1; fi
    echo "=== start $(date -u +%FT%TZ) ===" >> "$run/validator.log"
    # Genesis flags only apply to a new ledger; on restart the ledger's own genesis is kept.
    setsid solana-test-validator --quiet --ledger "$run/ledger" --bind-address 127.0.0.1 --rpc-port "$port" \
      --faucet-port "$((port + 1))" --dynamic-port-range "$((port + 10))-$((port + 40))" \
      --bpf-program "$VAULT_ID" "$run/sbf/counterflow_vault.so" \
      --bpf-program "$HOOK_ID" "$run/sbf/counterflow_transfer_hook.so" \
      < /dev/null >> "$run/validator.log" 2>&1 &
    echo $! > "$pidfile"
    for _ in $(seq 1 240); do
      if healthy; then exit 0; fi
      running || { tail -50 "$run/validator.log"; echo "validator exited during start" >&2; exit 1; }
      sleep 0.5
    done
    tail -50 "$run/validator.log"; echo "validator did not become healthy" >&2; exit 1 ;;
  restart)
    running || { echo "validator not running" >&2; exit 1; }
    pid="$(cat "$pidfile")"
    admin="$(command -v agave-validator || command -v solana-validator || true)"
    if [[ -n "$admin" ]] && "$admin" --ledger "$run/ledger" exit --force >> "$run/validator.log" 2>&1; then
      echo "=== graceful exit via $(basename "$admin") admin RPC $(date -u +%FT%TZ) ===" >> "$run/validator.log"
    else
      echo "=== admin exit unavailable; SIGTERM $(date -u +%FT%TZ) ===" >> "$run/validator.log"; kill -TERM "$pid"
    fi
    wait_gone "$pid"; rm -f -- "$pidfile"
    exec bash "$0" start ;;
  stop)
    if running; then pid="$(cat "$pidfile")"; kill -TERM "$pid"; wait_gone "$pid" || kill -KILL "$pid"; fi
    rm -f -- "$pidfile" ;;
  *) echo "usage: $0 start|restart|stop" >&2; exit 2 ;;
esac
