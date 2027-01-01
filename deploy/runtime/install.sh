#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077

readonly APP_UNIT=t3-boat-app.service RUNTIME_UNIT=t3-boat-runtime.service
readonly CHECK_UNIT=t3-boat-check.service
readonly ROOT=/opt/t3-boat PRIVATE=/etc/t3-boat DATA=/srv/t3-boat/data
readonly APP_USER=t3-app RUNTIME_USER=t3-boat-runtime
readonly RUNTIME=$ROOT/t3-boat-runtime STOCK=$ROOT/t3-0.1.18
readonly CONFIG=$PRIVATE/runtime.json PIN=$PRIVATE/environment-id
readonly DIGEST=f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2
SOURCE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
stage=
pending=

fail() {
    printf 't3-boat install: %s\n' "$*" >&2
    exit 1
}

cleanup() {
    if [[ -n $pending ]]; then rm -f -- "$pending"; fi
    if [[ -n $stage ]]; then rm -rf -- "$stage"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

present() { [[ -e $1 || -L $1 ]]; }

check_directory() {
    [[ -d $1 && ! -L $1 && $(stat -c '%U:%G:%a' -- "$1") == "$3:$4:$2" ]] ||
        fail "unexpected directory ownership or permissions at $1"
}

directory() {
    if ! present "$1"; then
        install -d -m "$2" -o "$3" -g "$4" -- "$1"
    fi
    check_directory "$@"
}

protected_file() {
    [[ -f $1 && ! -L $1 && $(stat -c '%u:%g:%a' -- "$1") == "0:0:$2" ]] ||
        fail "expected a root-owned regular file with mode $2 at $1"
}

install_once() {
    local source=$1 path=$2 mode=$3
    if ! present "$path"; then
        pending=$(mktemp -- "$(dirname -- "$path")/.t3-boat.XXXXXXXX")
        install -m "$mode" -o root -g root -- "$source" "$pending"
        # Link publishes the complete file and refuses to replace an existing path.
        ln -T -- "$pending" "$path"
        rm -f -- "$pending"
        pending=
    fi
    protected_file "$path" "$mode"
    cmp -s -- "$source" "$path" || fail "existing $path differs"
}

account() {
    local name=$1 home=$2 uid group actual_home shell
    if ! getent passwd "$name" >/dev/null; then
        useradd --system --user-group --no-create-home --home-dir "$home" --shell /usr/sbin/nologin "$name"
    fi
    IFS=: read -r _ _ uid group _ actual_home shell < <(getent passwd "$name")
    [[ $uid != 0 && $group != 0 && $actual_home == "$home" && $shell == /usr/sbin/nologin &&
        $(id -G "$name") == "$group" &&
        $(getent group "$group" | cut -d: -f1,4) == "$name:" ]] ||
        fail "existing $name is not a dedicated service account"
}

install_release() {
    local binary=$1 archive=$2
    [[ -f $binary && -x $binary && -f $archive ]] || fail "supply a built runtime and the official archive"

    directory "$ROOT" 755 root root
    stage=$(mktemp -d -- "$ROOT/.install.XXXXXXXX")
    cp -- "$archive" "$stage/release.tar.gz"
    printf '%s  %s\n' "$DIGEST" "$stage/release.tar.gz" | sha256sum --check --status ||
        fail "stock T3 archive SHA-256 mismatch"
    (umask 022; tar --extract --gzip --file "$stage/release.tar.gz" --directory "$stage"         --no-same-owner --no-same-permissions)
    [[ -x $stage/t3-linux-x64/t3 ]] || fail "stock T3 archive layout differs"
    if present "$STOCK"; then
        [[ -d $STOCK && ! -L $STOCK && -x $STOCK/t3 &&
            -z $(find "$STOCK" \( ! -user root -o ! -group root -o -perm /022 -o -type l \) -print -quit) ]] ||
            fail "existing stock T3 tree has unexpected ownership or permissions"
        diff --brief --recursive --no-dereference -- "$stage/t3-linux-x64" "$STOCK" >/dev/null ||
            fail "existing stock T3 tree differs"
    else
        mv -T -- "$stage/t3-linux-x64" "$STOCK"
    fi
    install_once "$binary" "$RUNTIME" 755

    account "$APP_USER" "$DATA"
    account "$RUNTIME_USER" /nonexistent
    [[ $(id -u "$APP_USER") != "$(id -u "$RUNTIME_USER")" ]] || fail "service users must have distinct UIDs"
    directory /srv/t3-boat 755 root root
    directory "$DATA" 700 "$APP_USER" "$APP_USER"
    runuser -u "$APP_USER" -- mkdir -p -m 700 -- "$DATA/.t3" "$DATA/projects"
    check_directory "$DATA/.t3" 700 "$APP_USER" "$APP_USER"
    check_directory "$DATA/projects" 700 "$APP_USER" "$APP_USER"

    directory /etc/t3code 755 root root
    install_once "$SOURCE/t3-policy.json" /etc/t3code/policy.json 644
    install_once "$SOURCE/check.py" "$ROOT/check.py" 644
    install_once "$SOURCE/$APP_UNIT" "/etc/systemd/system/$APP_UNIT" 644
    install_once "$SOURCE/$CHECK_UNIT" "/etc/systemd/system/$CHECK_UNIT" 644
    install_once "$SOURCE/$RUNTIME_UNIT" "/etc/systemd/system/$RUNTIME_UNIT" 644
    systemctl daemon-reload
    printf 'Installed units and binaries. Set up %s, then run bootstrap.\n' "$CONFIG"
}

with_config() {
    # Root opens the configuration for the runtime user's inherited stdin.
    runuser -u "$RUNTIME_USER" -- "$RUNTIME" "$1" - < "$CONFIG"
}

check_listener() {
    local pid sockets
    pid=$(systemctl show --property=MainPID --value "$APP_UNIT")
    [[ $pid =~ ^[1-9][0-9]*$ ]] || fail "the stock T3 service has no main process"
    sockets=$(ss -Hltnp 'sport = :3773')
    awk -v pid="$pid" '
        $4 == "127.0.0.1:3773" && index($0, "pid=" pid ",") { matched = 1 }
        END { exit !(NR == 1 && matched) }
    ' <<< "$sockets" || fail "port 3773 is not owned exclusively by the stock T3 loopback service"
}

bootstrap() {
    local id state first_pin=false
    protected_file "$RUNTIME" 755
    protected_file "$CONFIG" 600
    with_config validate

    state=$(systemctl show --property=ActiveState --value "$RUNTIME_UNIT")
    if ! present "$PIN" && [[ $state != inactive && $state != failed ]]; then
        fail "runtime must be stopped before pinning an environment"
    fi
    systemctl start "$APP_UNIT"
    id=$(with_config discover)
    check_listener
    if present "$PIN"; then
        protected_file "$PIN" 600
        [[ $id == "$(< "$PIN")" ]] || fail "stock T3 environment ID differs from the pin"
    else
        stage=$(mktemp -d -- "$PRIVATE/.bootstrap.XXXXXXXX")
        printf '%s\n' "$id" > "$stage/environment-id"
        install_once "$stage/environment-id" "$PIN" 600
        first_pin=true
    fi

    state=$(systemctl show --property=ActiveState --value "$RUNTIME_UNIT")
    case "$state" in
        active) ;;
        inactive|failed)
            state=$(systemctl show --property=UnitFileState --value "$RUNTIME_UNIT")
            case "$state" in
                disabled)
                    # A retry after a failed relay start must leave running stock alone.
                    if [[ $first_pin == true ]]; then
                        systemctl restart "$APP_UNIT"
                        [[ $(with_config discover) == "$id" ]] || fail "stock T3 environment ID differs from the pin"
                        check_listener
                    fi
                    ;;
                enabled) ;;
                *) fail "unexpected runtime unit file state: $state" ;;
            esac
            # The runtime verifies the pin itself before binding and notifying systemd.
            systemctl start "$RUNTIME_UNIT"
            ;;
        *) fail "runtime must reach a stable service state before bootstrap" ;;
    esac
    systemctl enable "$APP_UNIT" "$RUNTIME_UNIT"
    printf 'Verified pinned T3 Code v0.1.18. Private runtime listens on 127.0.0.1:8787.\n'
}

usage() { fail "usage: $0 install RUNTIME_BINARY T3_LINUX_X64_TAR_GZ | bootstrap"; }

case "${1:-}" in
    install) [[ $# == 3 ]] || usage ;;
    bootstrap) [[ $# == 1 ]] || usage ;;
    *) usage ;;
esac
[[ $EUID == 0 ]] || fail "run as root on the dedicated machine"
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || fail "Linux x86_64 is required"
directory "$PRIVATE" 700 root root
if present "$PRIVATE/install.lock"; then protected_file "$PRIVATE/install.lock" 600; fi
exec 9>>"$PRIVATE/install.lock"
flock -x 9
case "$1" in
    install) install_release "$2" "$3" ;;
    bootstrap) bootstrap ;;
esac
