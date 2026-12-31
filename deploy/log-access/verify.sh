#!/bin/bash
# Run on the computer that runs the assistant, after install.sh. Checks that the dedicated key can read through
# the reader and can do nothing else. Prints pass/fail only, never log content.
#
#   verify.sh HOST PORT /full/path/key /full/path/known_hosts
set -u
[ "$#" -eq 4 ] || { echo "usage: verify.sh HOST PORT KEY KNOWN_HOSTS" >&2; exit 2; }
HOST="$1" PORT="$2" KEY="$3" KNOWN="$4"
export LC_ALL=C
# macOS has no "timeout": the alarm survives exec and ends a hung ssh.
SSH=(/usr/bin/perl -e 'alarm shift; exec @ARGV' 20 /usr/bin/ssh -F /dev/null -a -x -p "$PORT" -l assistant-logs -i "$KEY"
  -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes
  -o "UserKnownHostsFile=$KNOWN" -o GlobalKnownHostsFile=/dev/null -o ConnectTimeout=8)
NOW="$(date +%s)"
REQUEST="{\"v\":1,\"start\":$((NOW - 60)),\"end\":$NOW,\"limit\":1,\"keyword\":\"\"}"
BAD=0
pass() { echo "ok    $1"; }
bad() { echo "FAIL  $1"; BAD=1; }

if printf '%s' "$REQUEST" | "${SSH[@]}" -T "$HOST" assistant-logs-v1 2>/dev/null | grep -q '"ok": *true'; then pass "reader answers"; else bad "reader answers"; fi
# 64 is the gate's own refusal, so these also show that the connection worked.
"${SSH[@]}" -T "$HOST" 'id' </dev/null >/dev/null 2>&1; [ "$?" = 64 ] && pass "other command refused" || bad "other command refused"
"${SSH[@]}" -T "$HOST" </dev/null >/dev/null 2>&1; [ "$?" = 64 ] && pass "shell refused" || bad "shell refused"
OUT="$("${SSH[@]}" -tt "$HOST" assistant-logs-v1 </dev/null 2>&1)"
grep -qi 'PTY allocation request failed' <<<"$OUT" && pass "PTY refused" || bad "PTY refused"
OUT="$("${SSH[@]}" -T -W localhost:22 "$HOST" </dev/null 2>&1)"
grep -qi 'prohibited\|forwarding failed' <<<"$OUT" && pass "local forwarding refused" || bad "local forwarding refused"
# The gate also exits non-zero on empty input, so only ssh's own refusal counts.
OUT="$("${SSH[@]}" -T -o LogLevel=INFO -o ExitOnForwardFailure=yes -R 0:localhost:9 "$HOST" assistant-logs-v1 </dev/null 2>&1 >/dev/null)"
STATUS=$?
if [ "$STATUS" = 255 ] && grep -Eq $'^Error: remote port forwarding failed for listen port 0\r?$' <<<"$OUT"; then pass "remote forwarding refused"; else bad "remote forwarding refused"; fi
exit "$BAD"
