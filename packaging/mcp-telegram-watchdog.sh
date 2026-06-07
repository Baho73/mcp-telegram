#!/usr/bin/env bash
# Self-heal the mcp-telegram shared daemons and the AmneziaWG tunnel they depend on.
# Run by mcp-telegram-watchdog.timer every ~2 minutes. All actions log to journald.
#
# Logic:
#   1. Tunnel: if awg0's last handshake is stale (>180s) AND a Telegram DC is unreachable,
#      restart awg-quick@awg0 (recover the outbound path).
#   2. Each RUNNING mcp-telegram@<user>: probe its IPC socket with telegram-status. A healthy
#      probe clears the failure marker. An unhealthy probe increments a per-unit failure marker
#      and the instance is restarted only on the SECOND consecutive failure (hysteresis) — so a
#      daemon that is merely busy with a long operation for one cycle is never restarted.
#
# Conservative by design: a healthy daemon is never touched. Fully removable (delete the
# .sh/.mjs/.service/.timer, `systemctl disable --now mcp-telegram-watchdog.timer`, rm /run/mcp-wd-*).
set -u

PROBE=/root/mcp-telegram-probe.mjs
NODE=/usr/bin/node
FAILS_AT=2  # restart only after this many consecutive bad probes

log() { echo "[mcp-watchdog] $*"; }

# --- 1. Tunnel health ---------------------------------------------------------
hs=$(awg show awg0 latest-handshakes 2>/dev/null | awk 'NR==1{print $2}')
if [ -n "${hs:-}" ] && [ "$hs" -gt 0 ] 2>/dev/null; then
  age=$(( $(date +%s) - hs ))
  if [ "$age" -gt 180 ]; then
    if ! timeout 6 bash -c '</dev/tcp/149.154.167.50/443' 2>/dev/null; then
      log "awg0 handshake stale ${age}s and Telegram DC unreachable -> restarting awg-quick@awg0"
      systemctl restart awg-quick@awg0
      sleep 6
    fi
  fi
fi

# --- 2. Daemon health (with 2-strike hysteresis) ------------------------------
units=$(systemctl list-units 'mcp-telegram@*.service' --state=running --no-legend 2>/dev/null | awk '{print $1}')
for unit in $units; do
  user=$(echo "$unit" | sed -E 's/^mcp-telegram@(.+)\.service$/\1/')
  envf="/etc/mcp-telegram/${user}.env"
  sp=$(grep -E '^TELEGRAM_SESSION_PATH=' "$envf" 2>/dev/null | head -1 | cut -d= -f2-)
  [ -z "$sp" ] && { log "$unit: no TELEGRAM_SESSION_PATH in $envf, skipping"; continue; }
  sock="$(dirname "$sp")/daemon.sock"
  marker="/run/mcp-wd-${user}.fail"
  status=$("$NODE" "$PROBE" "$sock" 2>/dev/null)
  if echo "$status" | grep -qi "Connected as"; then
    rm -f "$marker"  # healthy — reset strike count
  else
    fails=$(( $(cat "$marker" 2>/dev/null || echo 0) + 1 ))
    if [ "$fails" -ge "$FAILS_AT" ]; then
      log "$unit unhealthy ${fails}x (probe: '${status}') -> restart"
      systemctl restart "$unit"
      rm -f "$marker"
    else
      echo "$fails" > "$marker"
      log "$unit probe failed (${fails}/${FAILS_AT}, probe: '${status}') — will recheck next cycle"
    fi
  fi
done
