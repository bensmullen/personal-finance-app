#!/bin/bash
# Minimal fresh/cache paths from Buildroot 2f9129e7 support/download/dl-wrapper.
set -e
export BR_BACKEND_DL_GETOPTS=":hc:d:o:n:N:H:lru:qf:e"
quiet=
hfiles=()
while getopts ":c:d:D:o:n:N:H:f:u:q" OPT; do
  case "$OPT" in
    c) cset=$OPTARG;;
    d) dl_dir=$OPTARG;;
    D) ;;
    n) raw_base_name=$OPTARG;;
    N) base_name=$OPTARG;;
    f) filename=$OPTARG;;
    H) hfiles+=("$OPTARG");;
    o) output=$OPTARG;;
    u) uri=$OPTARG;;
    q) quiet=-q;;
    *) exit 1;;
  esac
done
shift $((OPTIND-1))

if [ -e "${output}" ]; then
  if support/download/check-hash ${quiet} "${output}" "${output##*/}" "${hfiles[@]}"; then
    exit 0
  elif [ "$?" -ne 2 ]; then
    exit 1
  fi
  rm -f "${output}"
fi

backend=${uri%%+*}
case "$backend" in
  ftp|ftps|smb) backend=curl;;
  *) backend=wget;;
esac
uri=${uri#*+}
tmpd=$(mktemp -d "$BUILD_DIR/.sample.XXXXXX")
trap 'rm -rf -- "$tmpd"' EXIT
tmpf="$tmpd/output"
cd "$tmpd"
"${OLDPWD}/support/download/${backend}" -c "$cset" -d "$dl_dir" \
  -n "$raw_base_name" -N "$base_name" -f "$filename" -u "$uri" -o "$tmpf" ${quiet} -- "$@"
cd "$OLDPWD"
support/download/check-hash ${quiet} "${tmpf}" "${output##*/}" "${hfiles[@]}"
mv -- "$tmpf" "$output"
