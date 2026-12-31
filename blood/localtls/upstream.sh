#!/bin/sh
set -eu

usage() {
    echo "usage: upstream.sh check|apply|diff <blood checkout> [tag]" >&2
    exit 2
}

[ $# -ge 2 ] || usage
action=$1
checkout=$2
here=$(cd "$(dirname "$0")" && pwd)
tag=${3:-v$(sed -n 's/.*toolchain: "\(.*\)".*/\1/p' "$here/../workspace.blood")}
files="live.blood package.blood sys.blood tls_shim.c"
work=$(mktemp -d "${TMPDIR:-/tmp}/localtls-upstream.XXXXXX")
trap 'rm -r "$work"' EXIT

fetch() {
    mkdir -p "$2"
    for file in $files; do
        git -C "$checkout" show "$1:pkg/tls/awslc/$file" > "$2/$file"
    done
    git -C "$checkout" show "$1:LICENSE" > "$2/LICENSE"
}

require_patched_is_this_copy() {
    fetch "$1" "$work/check"
    (cd "$work/check" && git apply -p1 "$here/upstream.patch")
    for file in $files LICENSE; do
        cmp "$work/check/$file" "$here/$file" || {
            echo "$1 plus upstream.patch does not give $here/$file" >&2
            exit 1
        }
    done
}

case $action in
check)
    require_patched_is_this_copy "$tag"
    if grep -n '"blood_tls_' "$here/sys.blood" "$here/package.blood"; then
        echo "a symbol has no localtls prefix" >&2
        exit 1
    fi
    echo "ok: $tag plus upstream.patch gives this copy"
    ;;
apply)
    require_patched_is_this_copy "$(cat "$here/upstream.tag")"
    fetch "$tag" "$work/b"
    (cd "$work/b" && git apply -p1 --reject "$here/upstream.patch") || {
        trap - EXIT
        echo "the patch does not apply to $tag, nothing was copied, see $work/b" >&2
        exit 1
    }
    for file in $files LICENSE; do
        cp "$work/b/$file" "$here/$file"
    done
    ;;
diff)
    fetch "$tag" "$work/a"
    mkdir "$work/b"
    for file in $files; do
        cp "$here/$file" "$work/b/$file"
    done
    rm "$work/a/LICENSE"
    (cd "$work" && git diff --no-index --no-prefix a b > "$here/upstream.patch") || [ $? -eq 1 ]
    echo "$tag" > "$here/upstream.tag"
    ;;
*)
    usage
    ;;
esac
