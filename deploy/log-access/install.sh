#!/bin/bash
# Creates the restricted "assistant-logs" log reader on the VPS. Run as root:
#
#   ssh root@HOST "bash -s -- $(cut -d' ' -f1,2 KEY.pub) TAG" < install.sh
#
# The arguments are the two words of an ed25519 PUBLIC key, then the journald
# SYSLOG_IDENTIFIER of your application: the only tag ever read. It refuses to
# overwrite anything, does not edit sshd_config or any existing account, and
# removes what it created if any step or check fails. Undo with uninstall.sh.
set -eu -o pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C
umask 022

fail() { echo "install: $*" >&2; exit 1; }

[ "$#" -eq 3 ] || fail "expected exactly: ssh-ed25519 <base64 public key> <journald tag>"
KEY_TYPE="$1"
KEY_BLOB="$2"
TAG="$3"
[[ "$TAG" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || fail "the journald tag may use letters, digits, . _ and - only"
[ "$KEY_TYPE" = "ssh-ed25519" ] || fail "only an ssh-ed25519 public key is accepted"
[[ "$KEY_BLOB" =~ ^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$ ]] || fail "that is not an ed25519 public key"

NAME=assistant-logs
HOME_DIR=/var/lib/assistant-logs
LIB_DIR=/usr/local/libexec/assistant-logs
SUDOERS=/etc/sudoers.d/assistant-logs
REQUIRED="/usr/bin/python3 /usr/bin/sudo /usr/bin/journalctl"

[ "$(uname -s)" = "Linux" ] || fail "this runs on the Linux VPS only"
[ "$(id -u)" = "0" ] || fail "run as root"
for f in $REQUIRED; do [ -x "$f" ] || fail "missing $f"; done
for c in useradd usermod userdel visudo sshd runuser; do command -v "$c" >/dev/null || fail "missing command $c"; done

# Nothing that already exists is touched.
if getent passwd "$NAME" >/dev/null; then fail "user $NAME already exists"; fi
if getent group "$NAME" >/dev/null; then fail "group $NAME already exists"; fi
for p in "$HOME_DIR" "$LIB_DIR" "$SUDOERS"; do
  if [ -e "$p" ] || [ -L "$p" ]; then fail "$p already exists"; fi
done
grep -Eq '^[#@]includedir[[:space:]]+/etc/sudoers\.d' /etc/sudoers || fail "/etc/sudoers does not include sudoers.d"

# A directory others can write to would let them replace what root runs.
safe_dir() {
  [ -d "$1" ] && [ ! -L "$1" ] || fail "$1 is not a plain directory"
  [ "$(stat -c %u "$1")" = "0" ] || fail "$1 is not owned by root"
  case "$(stat -c %a "$1")" in *[2367]?|*[2367]) fail "$1 is writable by group or others";; esac
}
mkdir -p /usr/local/libexec
for d in /usr/local /usr/local/libexec /etc/sudoers.d /var/lib; do safe_dir "$d"; done

MADE_USER=0 MADE_HOME=0 MADE_LIB=0 MADE_SUDOERS=0 DONE=0
undo() {
  [ "$DONE" = 1 ] && return 0
  echo "install: failed; removing what this run created" >&2
  if [ "$MADE_SUDOERS" = 1 ]; then rm -f "$SUDOERS"; fi
  if [ "$MADE_USER" = 1 ]; then userdel "$NAME" || true; fi
  if [ "$MADE_HOME" = 1 ]; then
    rm -f "$HOME_DIR/.ssh/authorized_keys"
    rmdir "$HOME_DIR/.ssh" "$HOME_DIR" 2>/dev/null || true
  fi
  if [ "$MADE_LIB" = 1 ]; then
    rm -f "$LIB_DIR/reader" "$LIB_DIR/gate" "$LIB_DIR/sudoers.new" "$LIB_DIR/installed"
    rmdir "$LIB_DIR" 2>/dev/null || true
  fi
}
trap undo EXIT
set -C # never overwrite through a redirect

mkdir "$LIB_DIR"; MADE_LIB=1
chmod 755 "$LIB_DIR"

# --- the root reader ---------------------------------------------------------
cat > "$LIB_DIR/reader" <<'READER'
#!/usr/bin/python3 -I
# Root-owned, takes no arguments. Reads one bounded JSON request on stdin and
# prints allowlisted metadata of journal entries with one tag. A raw log line,
# message body or journal field is never printed.
import json
import re
import signal
import subprocess
import sys
import time

JOURNALCTL = '/usr/bin/journalctl'
TAG = '@TAG@'
MAX_REQUEST = 1024
MAX_WINDOW = 7 * 86400
MAX_ROWS = 100
MAX_SCAN = 20000
MAX_SCAN_BYTES = 8 * 1024 * 1024
MAX_OUTPUT = 48 * 1024
MAX_TEXT = 200
DEADLINE = 15

# Error text keeps only these words; every other word becomes an ellipsis.
WORDS = frozenset("""
a abort aborted access account action active after again agent ai all allowed already an and api app are aspect at
attempt auth authentication authorization available
back bad balance be because been before blocked body bucket buffer build busy by
cache call callback cancelled cannot cast certificate channel check client close closed cluster code collection command
commit complete config configuration conflict connect connected connecting connection container content context cors count
create created credential credentials credit credits current cursor
data database deadline decode decrypt default delete denied dependency deploy deprecated destroyed did disabled
disconnected dns document does down download due duplicate during
empty enabled encode encrypt end endpoint entity env environment error exceeded exception exist exists exit expected
expired
fail failed failure fatal fetch field file find for forbidden format found from
gateway generate get graph
handle handler hang has have head header health heap host http
id in incoming incomplete index initialize input insert instance insufficient internal invalid is it
job json
key kill killed
large level limit limited listen load loading lock log login lost
many match maximum media memory message messenger method middleware migration missing model module mongo mongodb
name network new next no node not null number
object of off offline on only open operation or out outgoing overloaded
page parameter parse parsing path payload payment peer pending permission permissions platform policy pool port post
primary process processing provider proxy publish put
query queue quota
rate reach reached read ready received reconnect redis refresh refused reject rejected remote remove reply request
required reset resolve resource response restart result retries retry retrying return route run running
save schedule schema script search secret selection send sending sent server service session set setting settings
shutdown signature size skip skipped socket source space ssl stack start started startup state status stop storage
store stream string subscribe subscription success support supported syntax system
target task tenant terminated than the this throttled timed timeout tls to token too tried type
unable unauthorized undefined unexpected unhandled unique unknown unreachable unsupported update upload upstream url
usage user
valid validation value version
wait was webhook websocket while window with without worker write
""".split())

PART = r'[A-Za-z]{1,20}'
IDENT = re.compile(r'\A(?:%s)(?:[_.:-](?:%s))*[0-9]{0,2}\Z' % (PART, PART))
ERROR_NAME = re.compile(r'\A(?:[A-Z][A-Za-z]{0,40})?(?:Error|Exception)\Z')
ERRNO = re.compile(r'\b(E(?:CONNREFUSED|CONNRESET|CONNABORTED|TIMEDOUT|NOTFOUND|AI_AGAIN|HOSTUNREACH|NETUNREACH|PIPE|ADDRINUSE|ACCES|PERM|NOENT|NOSPC|NOMEM|MFILE))\b')
NAME_IN_TEXT = re.compile(r'\b([A-Z][A-Za-z]{0,40}(?:Error|Exception))\b')
STATUS_IN_TEXT = re.compile(r'\b(?:status(?:[ _]?code)?|HTTP)\b["\']?[ :=]{0,3}([1-5][0-9]{2})\b', re.I)
PROBLEM = re.compile(r'\b(?:error|errors|fail|failed|failure|exception|fatal|warn|warning|timeout|refused|denied|rejected|unhandled)\b|[A-Za-z](?:Error|Exception)\b', re.I)
KEYWORD = re.compile(r'\A[A-Za-z0-9 _.:-]{0,60}\Z')
SECRET_START = re.compile(r'\A(?:sk|pk|rk|gh[pousr]|xox|lin|akia|eyj)', re.I)


def safe_ident(v):
    if not isinstance(v, str) or len(v) > 60 or not IDENT.match(v):
        return None
    return None if SECRET_START.match(v) and re.search(r'[_-]', v) else v


CREDENTIAL = re.compile(r'token|passw|passcode|pwd|\bpass\b|\botp\b|\bpin\b|\bcvv\b|secret|authori[sz]ation|bearer|cookie|credential|api[ _-]?key', re.I)


def logger_message(obj):
    # The project logger writes {ts, level, message, ...}. Only its own error and
    # warn messages, and none that mentions a credential: its value could be an ordinary word.
    v = obj.get('message')
    if severity_of(first(obj.get('level'), obj.get('severity')), None) not in ('error', 'warn'):
        return None
    return None if not isinstance(v, str) or CREDENTIAL.search(v) else safe_text(v)


def safe_text(v):
    if not isinstance(v, str):
        return None
    # Never echo words from a credential-bearing error; a fixed status is safe.
    if CREDENTIAL.search(v):
        return 'Token expired' if re.search(r'\btoken expired\b', v, re.I) else None
    out, kept = [], 0
    for token in v[:2000].split():
        bare = token.strip('.,:;!?()[]{}"\'')
        ok = (bare.lower() in WORDS or ERRNO.fullmatch(bare) is not None
              or (ERROR_NAME.match(bare) is not None)
              or re.fullmatch(r'[1-5][0-9]{2}', bare) is not None)
        if ok:
            out.append(bare)
            kept += 1
        elif out and out[-1] != '\u2026':
            out.append('\u2026')
    return ' '.join(out)[:MAX_TEXT] if kept >= 2 else None


def number(v, low, high):
    return v if type(v) is int and low <= v <= high else None


def severity_of(level, priority):
    if type(level) is int:
        return 'error' if level >= 50 else 'warn' if level >= 40 else 'info' if level >= 30 else 'debug'
    if isinstance(level, str):
        found = {'fatal': 'error', 'error': 'error', 'warn': 'warn', 'warning': 'warn', 'info': 'info', 'debug': 'debug'}.get(level.lower())
        if found:
            return found
    return 'error' if priority in ('0', '1', '2', '3') else 'warn' if priority == '4' else 'info'


def first(*values):
    return next((v for v in values if v is not None), None)


def structured(obj, priority):
    error = obj.get('error') if isinstance(obj.get('error'), dict) else obj.get('err')
    error = error if isinstance(error, dict) else {}
    name = first(error.get('name'), obj.get('errorName'))
    row = {
        'severity': severity_of(first(obj.get('level'), obj.get('severity')), priority),
        'component': first(*[safe_ident(obj.get(k)) for k in ('component', 'module', 'service', 'scope')]),
        'event': first(*[safe_ident(obj.get(k)) for k in ('event', 'action')]),
        'status': first(*[first(number(v, 100, 599), safe_ident(v)) for v in (obj.get('status'), obj.get('statusCode'), obj.get('status_code'))]),
        'code': first(*[first(number(v, 0, 99999), safe_ident(v)) for v in (obj.get('code'), obj.get('errorCode'), obj.get('error_code'), error.get('code'))]),
        'error': name if isinstance(name, str) and ERROR_NAME.match(name) else None,
        # Never msg, body or text: they may carry what a customer wrote.
        'message': first(safe_text(obj.get('error')), safe_text(error.get('message')), safe_text(obj.get('errorMessage')), logger_message(obj)),
    }
    useful = row['severity'] in ('error', 'warn') or any(row[k] is not None for k in ('event', 'status', 'code', 'error', 'message'))
    return row if useful else None


def plain(line, priority):
    severity = severity_of(None, priority)
    if severity == 'info' and not PROBLEM.search(line):
        return None  # an ordinary line may be anything, including a message
    tag = re.match(r'\s*\[([^\]\s]{1,60})\]', line)
    name = NAME_IN_TEXT.search(line)
    errno = ERRNO.search(line)
    status = STATUS_IN_TEXT.search(line)
    row = {
        'severity': severity,
        'component': safe_ident(tag.group(1)) if tag else None,
        'event': None,
        'status': int(status.group(1)) if status else None,
        'code': errno.group(1) if errno else None,
        'error': name.group(1) if name else None,
        'message': safe_text(line),
    }
    return row if any(row[k] is not None for k in ('component', 'status', 'code', 'error', 'message')) else None


def safe_row(entry):
    message = entry.get('MESSAGE')
    stamp = entry.get('__REALTIME_TIMESTAMP')
    if not isinstance(message, str) or not isinstance(stamp, str) or not stamp.isdigit():
        return None
    priority = entry.get('PRIORITY')
    obj = None
    if message.lstrip().startswith('{'):
        try:
            obj = json.loads(message)
        except (ValueError, RecursionError):
            return None  # a broken or cut JSON line is not read as text
    row = structured(obj, priority) if isinstance(obj, dict) else plain(message, priority)
    if row is None:
        return None
    row = {k: v for k, v in row.items() if v is not None}
    row['time'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(int(stamp) // 1000000))
    return row


def parse_request(data, now):
    if len(data) > MAX_REQUEST:
        return None
    try:
        q = json.loads(data.decode('ascii'))
    except (ValueError, UnicodeError, RecursionError):
        return None
    if not isinstance(q, dict) or set(q) != {'v', 'start', 'end', 'limit', 'keyword'}:
        return None
    if number(q['v'], 1, 1) is None or number(q['limit'], 1, MAX_ROWS) is None:
        return None
    if not isinstance(q['keyword'], str) or not KEYWORD.match(q['keyword']):
        return None
    start, end = number(q['start'], 0, 2 ** 40), number(q['end'], 0, 2 ** 40)
    # Five minutes of slack for clocks that differ.
    if start is None or end is None or not start < end <= now + 300 or end - start > MAX_WINDOW or start < now - MAX_WINDOW - 300:
        return None
    return q


def read(q):
    argv = [JOURNALCTL, '--no-pager', '--quiet', '--output=json', '--output-fields=MESSAGE,PRIORITY', '--reverse',
            '--lines=%d' % MAX_SCAN, '--since=@%d' % q['start'], '--until=@%d' % q['end'], 'SYSLOG_IDENTIFIER=' + TAG]
    child = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             env={'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'}, close_fds=True)
    rows, scanned, size, used, truncated, oldest = [], 0, 0, 0, False, None
    needle = q['keyword'].lower()
    try:
        while True:
            line = child.stdout.readline(65536)
            if not line:
                break
            scanned += 1
            size += len(line)
            if size > MAX_SCAN_BYTES or scanned > MAX_SCAN:
                truncated = True
                break
            try:
                entry = json.loads(line.decode('utf-8', 'replace'))
                row = safe_row(entry) if isinstance(entry, dict) else None
                stamp = entry.get('__REALTIME_TIMESTAMP') if isinstance(entry, dict) else None
                if isinstance(stamp, str) and stamp.isdigit():
                    oldest = int(stamp) // 1000000
            except (ValueError, RecursionError):
                continue
            if row is None:
                continue
            # The keyword sees only what would be returned, so it cannot probe hidden text.
            if needle and needle not in ' '.join(str(v) for k, v in row.items() if k != 'time').lower():
                continue
            used += len(json.dumps(row))
            if len(rows) >= q['limit'] or used > MAX_OUTPUT:
                truncated = True
                break
            rows.append(row)
        if scanned >= MAX_SCAN:
            truncated = True
    finally:
        cut = child.poll() is None
        if cut:
            child.kill()
        child.wait()
        child.stdout.close()
    if not cut and child.returncode not in (0, 1):
        raise OSError('journal')
    out = {'v': 1, 'ok': True, 'rows': rows, 'truncated': truncated}
    if truncated and oldest is not None:
        out['scannedFrom'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(oldest))
    return out


class Timeout(BaseException):
    pass


def alarm(*_):
    raise Timeout()


def main():
    def refuse(code):
        sys.stdout.write(json.dumps({'v': 1, 'ok': False, 'error': code}) + '\n')
        return 1

    if len(sys.argv) != 1:
        return refuse('bad_request')
    signal.signal(signal.SIGALRM, alarm)
    signal.alarm(DEADLINE)
    try:
        q = parse_request(sys.stdin.buffer.read(MAX_REQUEST + 1), int(time.time()))
        if q is None:
            return refuse('bad_request')
        sys.stdout.write(json.dumps(read(q)) + '\n')
        return 0
    except Timeout:
        return refuse('timeout')
    except Exception:  # a traceback could quote a log line
        return refuse('journal_failed')
    finally:
        signal.alarm(0)


if __name__ == '__main__':
    sys.exit(main())
READER
# TAG was checked above, so it cannot change the program.
sed -i.bak "s/^TAG = '@TAG@'\$/TAG = '$TAG'/" "$LIB_DIR/reader"
rm -f "$LIB_DIR/reader.bak"
grep -Fqx "TAG = '$TAG'" "$LIB_DIR/reader" || fail "the reader tag was not set"
chmod 755 "$LIB_DIR/reader"

# --- the unprivileged forced command -----------------------------------------
cat > "$LIB_DIR/gate" <<'GATE'
#!/bin/sh
# The only thing the SSH key can run. No argument or client command is passed on.
[ "$#" -eq 0 ] && [ -z "${SSH_TTY:-}" ] && [ "${SSH_ORIGINAL_COMMAND:-}" = "assistant-logs-v1" ] || exit 64
exec /usr/bin/sudo -n /usr/local/libexec/assistant-logs/reader
GATE
chmod 755 "$LIB_DIR/gate"
printf 'assistant-logs 1\n' > "$LIB_DIR/installed"

# --- account and key ---------------------------------------------------------
useradd --system --user-group --home-dir "$HOME_DIR" --no-create-home --shell /bin/sh "$NAME"; MADE_USER=1
usermod --password '*' "$NAME" # no password login, without "locking" key login
[ "$(id -nG "$NAME")" = "$NAME" ] || fail "$NAME has extra groups"
mkdir "$HOME_DIR"; MADE_HOME=1
mkdir "$HOME_DIR/.ssh"
chmod 755 "$HOME_DIR" "$HOME_DIR/.ssh"
printf 'restrict,command="%s" %s %s assistant-logs\n' "$LIB_DIR/gate" "$KEY_TYPE" "$KEY_BLOB" > "$HOME_DIR/.ssh/authorized_keys"
chmod 644 "$HOME_DIR/.ssh/authorized_keys"

# --- the one sudo rule -------------------------------------------------------
cat > "$LIB_DIR/sudoers.new" <<'RULE'
Defaults:assistant-logs env_reset, !requiretty
assistant-logs ALL=(root) NOPASSWD: /usr/local/libexec/assistant-logs/reader ""
RULE
chmod 440 "$LIB_DIR/sudoers.new"
visudo -cf "$LIB_DIR/sudoers.new" >/dev/null || fail "sudo rule did not validate"
mv -n "$LIB_DIR/sudoers.new" "$SUDOERS"; MADE_SUDOERS=1
visudo -c >/dev/null || fail "sudo configuration did not validate"

# --- checks: the server's SSH settings must not undo the restrictions --------
SSHD="$(sshd -T -C "user=$NAME,host=localhost,addr=127.0.0.1")" || fail "cannot read the effective sshd settings"
has() { grep -Eiq "$1" <<<"$SSHD"; }
has '^pubkeyauthentication yes' || fail "sshd does not allow public key login"
has '^authorizedkeysfile (.* )?(%h/)?\.ssh/authorized_keys( |$)' || fail "sshd does not read .ssh/authorized_keys"
has '^permituserenvironment no' || fail "sshd allows user environment files"
if has '^forcecommand ' && ! has '^forcecommand none$'; then fail "a global ForceCommand would replace the restricted command"; fi
if has '^authorizedkeyscommand ' && ! has '^authorizedkeyscommand none$'; then fail "an AuthorizedKeysCommand could add other keys"; fi
if has '^trustedusercakeys ' && ! has '^trustedusercakeys none$'; then fail "an SSH user CA could sign unrestricted logins for this account"; fi
if has '^allowusers ' && ! has "^allowusers (.* )?$NAME( |\$)"; then fail "sshd AllowUsers excludes $NAME; this script does not edit sshd_config"; fi
if has '^allowgroups ' && ! has "^allowgroups (.* )?$NAME( |\$)"; then fail "sshd AllowGroups excludes $NAME; this script does not edit sshd_config"; fi

# --- checks: what the account can and cannot do ------------------------------
unset SSH_TTY # an admin's terminal session must not look like a PTY to the gate
as_user() { runuser -u "$NAME" -- "$@"; }
NOW="$(date +%s)"
REQUEST="{\"v\":1,\"start\":$((NOW - 60)),\"end\":$NOW,\"limit\":1,\"keyword\":\"\"}"
OUT="$(printf '%s' "$REQUEST" | as_user env SSH_ORIGINAL_COMMAND=assistant-logs-v1 "$LIB_DIR/gate")" || fail "the reader did not run"
grep -q '"ok": *true' <<<"$OUT" || fail "the reader did not answer"
if as_user env SSH_ORIGINAL_COMMAND=id "$LIB_DIR/gate" </dev/null >/dev/null 2>&1; then fail "another command was accepted"; fi
if as_user /usr/bin/sudo -n "$LIB_DIR/reader" extra </dev/null >/dev/null 2>&1; then fail "sudo accepted an argument"; fi
if as_user /usr/bin/sudo -n /bin/sh -c true </dev/null >/dev/null 2>&1; then fail "$NAME can run a shell as root"; fi
[ -z "$(as_user journalctl --quiet --lines=1 SYSLOG_IDENTIFIER="$TAG" 2>/dev/null || true)" ] || fail "$NAME can read the journal directly"

DONE=1
echo "install: done. Now run verify.sh from your own computer to test the key itself."
