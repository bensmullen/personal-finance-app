#!/bin/bash
set -euo pipefail
umask 077

recipe=$(cd -- "$(dirname -- "$0")" && pwd -P)
probe=$(realpath -- "$recipe/../guest-probe.sh")
destination=$1
shift
[[ $# == 6 && $1 =~ ^[0-9a-f]{40}$ && $2 =~ ^[0-9a-f]{40}$ && $3 =~ ^[1-9][0-9]*$ && $4 == 1 ]]
[[ $5 == ubuntu24 && $6 =~ ^[0-9][0-9.]+$ && $(uname -m) == x86_64 ]]
[[ $destination == /* && ! -e $destination && ! -L $destination ]]

work=$(mktemp -d /tmp/gf06-guest.XXXXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/home" "$work/tmp" "$work/dl" "$work/fetched" "$work/admitted"
export HOME="$work/home" TMPDIR="$work/tmp" PYTHONDONTWRITEBYTECODE=1
export GF06_BUILDROOT="$work/buildroot-2025.02.20"
export GF06_FETCHED="$work/fetched" GF06_ADMITTED="$work/admitted"

for tool in curl flock gpg readelf xz xzcat; do
  command -v "$tool" >/dev/null || { printf 'Missing host prerequisite %s\n' "$tool" >&2; exit 1; }
done

bounded() {
  local phase=$1
  shift
  printf 'GF-06 %s\n' "$phase"
  "$@" 2>&1 | python3 -c '
import sys
tail = b""
while chunk := sys.stdin.buffer.read(16384):
    tail = (tail + chunk)[-32768:]
sys.stdout.buffer.write(tail)
' > "$work/phase.log" || {
    # Quoting the tail keeps compiler output from becoming runner commands.
    python3 -c 'import json, sys; print(json.dumps(sys.stdin.read()))' < "$work/phase.log"
    return 1
  }
}

check_wget_binding() {
  local expected=$1 actual
  shift
  actual=$("$@" -s VARS=BR2_WGET printvars) && [[ $actual == "$expected" ]]
}

bounded "authenticate release" python3 "$recipe/source.py" release "$work"
bounded "extract authenticated release" tar -xJf "$work/buildroot-2025.02.20.tar.xz" \
  --no-same-owner --no-same-permissions -C "$work"
cd -- "$GF06_BUILDROOT"
bounded "check reviewed package metadata" python3 "$recipe/source.py" metadata "$GF06_BUILDROOT"

bounded "install private download guards" python3 "$recipe/source.py" install "$GF06_BUILDROOT" "$work/wget"

cp -- "$recipe/guest.defconfig" "$recipe/kernel.config" .
printf 'BR2_WGET="%s"\n' "$work/wget" >> guest.defconfig
out="$work/output"
# DOWNLOAD assigns WGET from BR2_WGET. Buildroot clears MAKEOVERRIDES for
# package submakes, so keep the same binding in the resolved configuration.
configured_make=(make "O=$out" "BR2_DL_DIR=$work/dl")
build=("${configured_make[@]}" "BR2_WGET=$work/wget")
bounded "resolve build configuration" "${build[@]}" BR2_DEFCONFIG="$GF06_BUILDROOT/guest.defconfig" defconfig
bounded "check final Buildroot configuration" python3 "$recipe/audit.py" configure "$out/.config"
bounded "check effective download binding" check_wget_binding "BR2_WGET=$work/wget" "${build[@]}"
bounded "check persisted download binding" check_wget_binding "BR2_WGET=\"$work/wget\"" "${configured_make[@]}"
bounded "check Buildroot host prerequisites" "${build[@]}" dependencies
bounded "record source and license declarations" /bin/bash -c \
  'dest=$1; shift; exec "$@" > "$dest"' bash "$work/packages.json" "${build[@]}" -s show-info
bounded "check package download plan" python3 "$recipe/source.py" plan "$GF06_BUILDROOT" "$work/packages.json"
bounded "admit pinned source archives" "${build[@]}" source

# Generate a full config from the authenticated, Buildroot-patched BusyBox.
# KCONFIG_ALLCONFIG applies the required choices during allnoconfig, so newly
# visible options receive the same all-no treatment as other optional symbols.
busybox="$out/build/busybox-1.37.0"
bounded "prepare admitted BusyBox source" "${build[@]}" busybox-patch
bounded "generate closed BusyBox configuration" env KCONFIG_ALLCONFIG="$recipe/busybox.config" \
  KCONFIG_NOTIMESTAMP=1 make -C "$busybox" allnoconfig
cp -- "$busybox/.config" busybox.config
bounded "resolve BusyBox with Buildroot fixups" "${build[@]}" busybox-configure
bounded "check resolved BusyBox configuration" python3 "$recipe/audit.py" busybox \
  "$GF06_BUILDROOT/busybox.config" "$busybox/.config"
bounded "build pinned guest" "${build[@]}"
bounded "audit and stage candidate artifacts" python3 "$recipe/audit.py" "$work" "$out" "$probe" "$@"
mv -- "$work/publish" "$destination"
