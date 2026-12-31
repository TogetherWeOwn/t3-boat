#!/bin/bash
# Run inside a fresh, disposable Linux systemd fixture with only loopback.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
umask 077

fail() { printf 'runtime installer test: %s\n' "$*" >&2; exit 1; }

[[ $# == 3 && $1 == --disposable ]] ||
    fail "usage: $0 --disposable RUNTIME_BINARY T3_LINUX_X64_TAR_GZ"
[[ $EUID == 0 && $(< /proc/1/comm) == systemd ]] || fail "requires root and systemd as PID 1"
links=(/sys/class/net/*)
[[ ${links[*]} == /sys/class/net/lo ]] || fail "requires a fixture with only loopback"

app=t3-boat-app.service
relay=t3-boat-runtime.service
relay_user=t3-boat-runtime
root=/opt/t3-boat
data=/srv/t3-boat/data
config=/etc/t3-boat/runtime.json
pin=/etc/t3-boat/environment-id
token=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
installer=$(dirname -- "$(realpath -- "$0")")/install.sh
binary=$2 archive=$3

for path in "$root" "${data%/*}" "${config%/*}" /etc/t3code/policy.json \
    "/etc/systemd/system/$app" "/etc/systemd/system/$relay"; do
    [[ ! -e $path && ! -L $path ]] || fail "fixture is not fresh at $path"
done
for user in t3-app "$relay_user"; do
    if getent passwd "$user" >/dev/null; then fail "fixture already has account $user"; fi
done
[[ -z $(ss -Hltn '( sport = :3773 or sport = :8787 )') ]] || fail "test ports are in use"

scratch=$(mktemp -d /var/tmp/t3-boat-install-test.XXXXXXXX)
trap 'rm -rf -- "$scratch"' EXIT
trap 'printf "runtime installer test: line %s failed\n" "$LINENO" >&2' ERR

expect_failure() {
    local message=$1
    shift
    if "$@" > "$scratch/expected-error" 2>&1 || ! grep -Fq -- "$message" "$scratch/expected-error"; then
        cat -- "$scratch/expected-error" >&2
        fail "expected failure containing: $message"
    fi
}

main_pid() { systemctl show -p MainPID --value "$1"; }

listener() {
    local port=$1 pid=$2
    ss -Hltnp "sport = :$port" | awk -v endpoint="127.0.0.1:$port" -v pid="$pid" '
        $4 == endpoint && index($0, "pid=" pid ",") { matched = 1 }
        END { exit !(NR == 1 && matched) }
    '
}

ready() {
    curl --noproxy '*' --max-time 5 -fsS -H "X-T3-Boat-Runtime: $token" http://127.0.0.1:8787/_t3/ready
}

touch "$scratch/bad.tar.gz"
expect_failure 'SHA-256 mismatch' "$installer" install "$binary" "$scratch/bad.tar.gz"
[[ ! -e $root/t3-0.1.18 ]]
"$installer" install "$binary" "$archive"
[[ -z $(ss -Hltn '( sport = :3773 or sport = :8787 )') ]]
[[ $("$root/t3-0.1.18/t3" --version) == 't3 v0.1.18' ]]
for path in "$data" "$data/.t3" "$data/projects"; do
    [[ $(stat -c '%U:%G:%a' -- "$path") == t3-app:t3-app:700 ]]
done
runuser -u t3-app -- touch "$data/projects/installer-fixture"
printf 'Archive rejection, stock version and private data directories passed (PAM umask %s).\n' \
    "$(runuser -u t3-app -- sh -c 'umask')"

printf '{"publicOrigin":"http://t3.example.test","boatOrigin":"https://test-8787.on.boat.dev","runtimeToken":"%s"}\n' "$token" > "$config"
chmod 644 "$config"
expect_failure 'expected a root-owned regular file with mode 600' "$installer" bootstrap
chmod 600 "$config"
expect_failure 'invalid publicOrigin' "$installer" bootstrap
[[ ! -e $pin && -z $(ss -Hltn '( sport = :3773 or sport = :8787 )') ]]
printf '{"publicOrigin":"https://t3.example.test","boatOrigin":"https://test-8787.on.boat.dev","runtimeToken":"%s"}\n' "$token" > "$config"
runuser -u "$relay_user" -- test ! -r "$config"
"$installer" bootstrap

app_pid=$(main_pid "$app")
relay_pid=$(main_pid "$relay")
listener 3773 "$app_pid"
listener 8787 "$relay_pid"
[[ $(awk '$1 == "Uid:" { print $3 }' "/proc/$app_pid/status") == "$(id -u t3-app)" ]]
[[ $(awk '$1 == "Uid:" { print $3 }' "/proc/$relay_pid/status") == "$(id -u "$relay_user")" ]]
credentials=/proc/$relay_pid/root/run/credentials/$relay
cmp -s "$config" "$credentials/runtime.json"
cmp -s "$pin" "$credentials/environment-id"
for path in "$config" "$pin"; do [[ $(stat -c '%u:%g:%a' -- "$path") == 0:0:600 ]]; done
for unit in "$app" "$relay"; do systemctl is-active --quiet "$unit"; systemctl is-enabled --quiet "$unit"; done
pinned=$(< "$pin")
pin_inode=$(stat -c '%i' -- "$pin")
expected=$(printf '{"ok":true,"environmentId":"%s","version":"0.1.18"}' "$pinned")
[[ $(ready) == "$expected" ]]
printf 'Config rejection and retry, systemd credentials, loopback listeners and pinned readiness passed.\n'

"$installer" install "$binary" "$archive"
"$installer" bootstrap
[[ -e $data/projects/installer-fixture && $(< "$pin") == "$pinned" && $(stat -c '%i' -- "$pin") == "$pin_inode" ]]
[[ $(main_pid "$app") == "$app_pid" && $(main_pid "$relay") == "$relay_pid" && $(ready) == "$expected" ]]
printf 'Install and bootstrap rerun preserved data, the pin and both service processes.\n'

systemctl stop "$relay"
printf '00000000-0000-0000-0000-000000000001\n' > "$pin"
expect_failure 'environment ID differs from the pin' "$installer" bootstrap
[[ $(< "$pin") == 00000000-0000-0000-0000-000000000001 ]]
expect_failure 'failed' systemctl start "$relay"
systemctl stop "$relay"
[[ -z $(ss -Hltn 'sport = :8787') ]]
printf '%s\n' "$pinned" > "$pin"
"$installer" bootstrap
[[ $(main_pid "$app") == "$app_pid" && $(ready) == "$expected" ]]
systemctl stop "$app" "$relay"
[[ -z $(ss -Hltn '( sport = :3773 or sport = :8787 )') ]]
printf 'Pin mismatch refused by bootstrap and by systemd startup. Restoring the pin recovered readiness.\n'
