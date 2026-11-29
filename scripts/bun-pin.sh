#!/bin/sh
# The Bun this tree pins: the first version on the `bun` line of the root .tool-versions, the one place the pin lives.
# mise, which reads that file natively, and CI's setup-bun read it there;
# the scripts that fetch or choose a Bun read it here, so all of them read it one way.
#
#   scripts/bun-pin.sh [TREE]
#       prints the version, from TREE's .tool-versions (default: the tree this script is in), and exits 0; or says
#       "no bun pin in <file>" on stderr and exits 1, when the file is missing or has no bun line with a version.
#
# The line is read as asdf and mise read it: whitespace between the tool and its versions, anything after a `#` a
# comment, a line that starts with `#` a comment, the first version the one used, a carriage return no part of it.
tree=${1:-$(cd "$(dirname "$0")/.." && pwd -P)}
file=$tree/.tool-versions
version=$(tr -d '\r' 2> /dev/null < "$file" | sed -e 's/#.*//' | awk '$1 == "bun" && NF > 1 { print $2; exit }')
if [ -z "$version" ]; then
  printf 'no bun pin in %s\n' "$file" >&2
  exit 1
fi
printf '%s\n' "$version"
