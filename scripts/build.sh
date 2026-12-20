#!/usr/bin/env bash

set -euo pipefail

# Build the cp_g7221 audio tool locally. Clones the G.722.1 codec library
# (pinned commit, same as in the Dockerfile) into third_party/ and compiles
# scripts/cp_g7221.c against it.

G7221_REPO='https://github.com/timando/g722_1'
G7221_COMMIT='051e4aab8ba7e2179be61ad63ff279ed16fa7176'

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
lib_dir="$root/third_party/g722_1"

function fetch_lib() {
    if [[ -d $lib_dir/.git ]]; then
        return
    fi

    echo 'Cloning the G.722.1 codec library'
    git clone --quiet "$G7221_REPO" "$lib_dir"
    git -C "$lib_dir" checkout --quiet "$G7221_COMMIT"
}

function build_lib() {
    local misc

    if [[ -f $lib_dir/src/.libs/libg722_1.a ]]; then
        return
    fi

    # The library ships config.guess/config.sub that predate aarch64; use the
    # system ones when available.
    for misc in /usr/share/misc /usr/share/automake-*; do
        if [[ -f $misc/config.guess && -f $misc/config.sub ]]; then
            cp "$misc/config.guess" "$misc/config.sub" "$lib_dir/config/"
            break
        fi
    done

    # A fresh clone has random timestamps, so tell make not to regenerate the
    # shipped autotools files.
    echo 'Building the G.722.1 codec library'
    (
        cd "$lib_dir"
        ./configure --disable-shared >/dev/null
        make ACLOCAL=true AUTOCONF=true AUTOMAKE=true AUTOHEADER=true >/dev/null
    )
}

function build_tool() {
    echo 'Compiling cp_g7221'
    mkdir --parents "$root/out"
    gcc -O2 -I "$lib_dir/src" \
        "$root/scripts/cp_g7221.c" \
        "$lib_dir/src/.libs/libg722_1.a" \
        -lm -o "$root/out/cp_g7221"
    echo "Built $root/out/cp_g7221"
}

function main() {
    fetch_lib
    build_lib
    build_tool
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
    main "$@"
fi
