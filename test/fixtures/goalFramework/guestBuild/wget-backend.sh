#!/bin/bash
# Argument parsing and command shape from Buildroot 2f9129e7 support/download/wget.
set -e
quiet=
while getopts "${BR_BACKEND_DL_GETOPTS}" OPT; do
  case "$OPT" in
    q) quiet=-q;;
    o) output=$OPTARG;;
    f) filename=$OPTARG;;
    u) url=$OPTARG;;
    e) encode=-e;;
    :|\?) exit 1;;
  esac
done
shift $((OPTIND-1))
[ -n "${encode}" ] && filename=${filename//\?/%3F}
eval ${WGET} ${quiet} "$@" -O "'${output}'" "'${url}/${filename}'"
