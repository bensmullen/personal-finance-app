#!/bin/bash
set -euo pipefail
umask 077

recipe=$(cd -- "$(dirname -- "$0")" && pwd -P)
probe=$(realpath -- "$recipe/../guest-probe.sh")
mode=full
if [[ ${1:-} == --config-only ]]; then
  mode=config-only
  shift
fi
[[ $# == 7 ]] || { printf 'Unexpected GF-06 recipe arguments\n' >&2; exit 1; }
destination=$1
shift
[[ $# == 6 && $1 =~ ^[0-9a-f]{40}$ && $2 =~ ^[0-9a-f]{40}$ && $3 =~ ^[1-9][0-9]*$ && $4 == 1 ]]
[[ $5 == ubuntu24 && $6 =~ ^[0-9][0-9.]+$ && $(uname -m) == x86_64 ]]
[[ $destination == /* && ! -e $destination && ! -L $destination ]]

work=$(mktemp -d /tmp/gf06-guest.XXXXXXXXXX)
evidence=
trap 'rm -rf -- "$work"; if [[ -n $evidence ]]; then rm -rf -- "$evidence"; fi' EXIT
witness_args=()
if [[ $mode == config-only ]]; then
  # Allow cooperative cleanup after the foreground pipeline returns. The
  # outer supervisor retains group ownership independently of this trap.
  trap 'exit 124' TERM INT HUP
  [[ ! -e $destination.stage && ! -L $destination.stage ]]
  evidence=$(mktemp -d "${destination}.partial.XXXXXXXXXX")
  mkdir "$work/witness"
  witness_args=("$work/witness")
fi
mkdir "$work/home" "$work/tmp" "$work/dl" "$work/fetched" "$work/admitted"
export HOME="$work/home" TMPDIR="$work/tmp" PYTHONDONTWRITEBYTECODE=1
export GF06_BUILDROOT="$work/buildroot-2025.02.20"
export GF06_FETCHED="$work/fetched" GF06_ADMITTED="$work/admitted"

host_tools=(cc curl flock gpg readelf xz xzcat)
if [[ $mode == config-only ]]; then
  host_tools+=(bzip2 make patch python3 tar)
else
  host_tools+=(timeout)
fi
for tool in "${host_tools[@]}"; do
  command -v "$tool" >/dev/null || { printf 'Missing host prerequisite %s\n' "$tool" >&2; exit 1; }
done

if [[ $mode == config-only ]]; then
  # Public-key verification needs no agent. Prevent GnuPG from autostarting
  # a daemon outside the recipe group during the key import.
  mkdir "$work/bin"
  cat > "$work/bin/gpg" <<'EOF'
#!/bin/bash
exec /usr/bin/gpg --no-autostart "$@"
EOF
  chmod 700 "$work/bin/gpg"
  export PATH="$work/bin:$PATH"
fi

bounded() {
  local phase=$1
  shift
  local status=0
  if [[ $mode == config-only ]]; then
    printf '%s\n' "$phase" > "$destination.stage"
  fi
  printf 'GF-06 %s\n' "$phase"
  "$@" 2>&1 | python3 -c '
import sys
tail = b""
prompt = False
while chunk := sys.stdin.buffer.read(16384):
    if sys.argv[1] == "apply BusyBox Kconfig fixups":
        text = (tail[-128:] + chunk).lower()
        prompt |= any(problem in text for problem in (
            b"end of file", b"console input/output is redirected", b"aborted!"))
    tail = (tail + chunk)[-32768:]
sys.stdout.buffer.write(tail)
sys.exit(int(prompt))
' "$phase" > "$work/phase.log" || status=$?
  if (( status != 0 )); then
    # Quoting the tail keeps compiler output from becoming runner commands.
    python3 -c 'import json, sys; print(json.dumps(sys.stdin.buffer.read().decode("utf-8", "replace")))' < "$work/phase.log"
    if [[ $mode == full ]]; then
      return 1
    fi
    return "$status"
  fi
  if [[ $mode == config-only ]]; then
    { printf '%s\0' "$phase" "$@"; printf '0\n'; } >> "$work/stages"
  fi
}

check_wget_binding() {
  local expected=$1 actual
  shift
  actual=$("$@" -s VARS=BR2_WGET printvars) && [[ $actual == "$expected" ]]
}

record_busybox_vars() {
  local output=$1
  shift
  "$@" > "$output"
}

witness() {
  local phase=$1
  shift
  if [[ $mode == config-only ]]; then
    bounded "$phase" "$@" "${witness_args[@]}"
  else
    "$@"
  fi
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

# Use the host producer in the authenticated, Buildroot-patched BusyBox tree.
busybox="$out/build/busybox-1.37.0"
if [[ $mode == config-only ]]; then
  busybox_vars=(BUSYBOX_DIR BUSYBOX_FINAL_DOWNLOAD_DEPENDENCIES BUSYBOX_FINAL_EXTRACT_DEPENDENCIES
                BUSYBOX_FINAL_PATCH_DEPENDENCIES BUSYBOX_KCONFIG_DEPENDENCIES)
  bounded "resolve BusyBox Kconfig target" record_busybox_vars "$work/busybox-vars" \
    "${build[@]}" -s "VARS=${busybox_vars[*]}" printvars
  bounded "verify BusyBox Kconfig target" python3 "$recipe/config-evidence.py" target "$work"
  bounded "admit pinned BusyBox archive" "${build[@]}" busybox-source
  bounded "verify BusyBox admission" python3 "$recipe/config-evidence.py" admission "$work"
else
  bounded "admit pinned source archives" "${build[@]}" source
fi
bounded "prepare admitted BusyBox source" "${build[@]}" busybox-patch
resolved="$GF06_BUILDROOT/busybox.config"
if [[ $mode == config-only ]]; then
  bounded "verify applied BusyBox patches" python3 "$recipe/config-evidence.py" patches "$work"
fi
witness "resolve BusyBox host configuration" python3 "$recipe/busybox-config.py" resolve "$busybox" "$resolved"
if [[ $mode == config-only ]]; then
  bounded "check fresh BusyBox Kconfig stamps" python3 "$recipe/config-evidence.py" fresh "$work"
  bounded "apply BusyBox Kconfig fixups" "${build[@]}" "$busybox/.stamp_kconfig_fixup_done" </dev/null
  bounded "check BusyBox Kconfig stamps and build effects" python3 "$recipe/config-evidence.py" fixed "$work"
else
  bounded "resolve BusyBox with Buildroot fixups" timeout --kill-after=5s 120s \
    "${build[@]}" busybox-configure </dev/null
fi
witness "witness post-fixup BusyBox configuration" python3 "$recipe/busybox-config.py" post-fixup "$busybox" "$resolved"
if [[ $mode == config-only ]]; then
  printf '%s\n' 'validate and publish configuration evidence' > "$destination.stage"
  python3 "$recipe/config-evidence.py" publish "$work" "$evidence" "$destination" "$@"
  exit 0
fi
bounded "check private toolchain runtime before target finalize" python3 "$recipe/audit.py" toolchain-runtime "$out"
cat -- "$work/phase.log"
bounded "build private host elfutils" "${build[@]}" host-elfutils </dev/null
bounded "check private host ELF readiness" python3 "$recipe/audit.py" host-elf "$work"
cat -- "$work/phase.log"
bounded "configure Linux kernel" "${build[@]}" linux-configure </dev/null
bounded "check resolved Linux kernel configuration" python3 "$recipe/audit.py" kernel-config \
  "$out/build/linux-6.12.117/.config"
bounded "build pinned guest" "${build[@]}"
bounded "record final source and license declarations" /bin/bash -c \
  'dest=$1; shift; exec "$@" > "$dest"' bash "$work/packages.json" "${build[@]}" -s show-info
bounded "audit and stage candidate artifacts" python3 "$recipe/audit.py" "$work" "$out" "$probe" "$@"
mv -- "$work/publish" "$destination"
