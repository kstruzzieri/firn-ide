#!/bin/sh
# Fails when the Linux binary needs a newer glibc than Firn's declared floor.
# objdump -T lists each dynamic symbol with the glibc symbol version it was
# linked against, and the binary does not start on a glibc older than the
# newest of them. Also fails unless the binary was built on the floor's own
# glibc: the build image IS the floor, and a newer image can bring newer GTK,
# GLib or WebKitGTK calls that no GLIBC_ version shows.
# Usage: check-glibc-floor.sh <binary> <floor, e.g. 2.39>
set -eu

binary=$1
floor=$2

# Numeric, field by field: a plain sort puts 2.4 after 2.34.
version_sort() {
  sort -t. -k1,1n -k2,2n -k3,3n "$@"
}

newer_than_floor() {
  [ "$(printf '%s\n%s\n' "$floor" "$1" | version_sort | tail -n 1)" != "$floor" ]
}

symbols=$(objdump -T "$binary")
# GLIBC_PRIVATE imports can disappear even on a newer glibc.
private_imports=$(printf '%s\n' "$symbols" | awk '
  /[[:space:]]\*UND\*[[:space:]]/ && ($(NF-1) == "(GLIBC_PRIVATE)" || $(NF-1) == "GLIBC_PRIVATE") {
    print "  " $NF
  }
')
if [ -n "$private_imports" ]; then
  printf '%s imports GLIBC_PRIVATE symbols outside the public glibc ABI:\n%s\n' "$binary" "$private_imports" >&2
  exit 1
fi

versions=$(printf '%s\n' "$symbols" | { grep -o 'GLIBC_[0-9][0-9.]*' || true; } | sed 's/^GLIBC_//' | version_sort -u)

if [ -z "$versions" ]; then
  echo "no GLIBC_ symbol versions in $binary: not a dynamically linked glibc binary, or objdump printed no symbols" >&2
  exit 1
fi

echo "newest GLIBC_ version $binary needs: GLIBC_$(printf '%s\n' "$versions" | tail -n 1) (floor: glibc $floor)"

fail=0
for version in $versions; do
  if newer_than_floor "$version"; then
    echo "$binary needs GLIBC_$version, newer than the glibc $floor floor, for:" >&2
    printf '%s\n' "$symbols" | awk -v want="GLIBC_$version" '{
      for (i = 1; i <= NF; i++) {
        field = $i
        gsub(/[()]/, "", field)
        if (field == want) { print "  " $NF; next }
      }
    }' >&2
    fail=1
  fi
done

built_on=$(getconf GNU_LIBC_VERSION)
if [ "$built_on" != "glibc $floor" ]; then
  echo "$binary was built on $built_on, but the floor is glibc $floor: move the floor with the build image (README, workflows, cicd.test.ts)" >&2
  fail=1
fi

exit $fail
