#!/bin/bash
# Removes exactly what install.sh created. Run as root:
#
#   ssh root@HOST "bash -s" < uninstall.sh
set -eu -o pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C

fail() { echo "uninstall: $*" >&2; exit 1; }
[ "$#" -eq 0 ] || fail "takes no arguments"

NAME=assistant-logs
HOME_DIR=/var/lib/assistant-logs
LIB_DIR=/usr/local/libexec/assistant-logs
SUDOERS=/etc/sudoers.d/assistant-logs

[ "$(uname -s)" = "Linux" ] || fail "this runs on the Linux VPS only"
[ "$(id -u)" = "0" ] || fail "run as root"
[ -f "$LIB_DIR/installed" ] && [ "$(cat "$LIB_DIR/installed")" = "assistant-logs 1" ] || fail "no installation made by install.sh was found; nothing was changed"

rm -f "$SUDOERS" "$HOME_DIR/.ssh/authorized_keys" # access ends here
if getent passwd "$NAME" >/dev/null; then
  pkill -KILL -u "$NAME" || true
  sleep 1
  userdel "$NAME"
fi
if [ -d "$HOME_DIR/.ssh" ]; then rmdir "$HOME_DIR/.ssh"; fi
if [ -d "$HOME_DIR" ]; then rmdir "$HOME_DIR"; fi
rm -f "$LIB_DIR/reader" "$LIB_DIR/gate" "$LIB_DIR/installed"
rmdir "$LIB_DIR"
echo "uninstall: done."
