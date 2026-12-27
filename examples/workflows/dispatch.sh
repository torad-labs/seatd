#!/usr/bin/env bash
# Generated from wiki/Dispatch.md by docs/render-handbook.sh
set -eu
umask 077
work=$(mktemp -d)
trap 'rm -r -- "$work"' EXIT
export LC_ALL=C
seatd build examples/programs/dispatch.ts -o "$work/dispatch.plan" >"$work/build.json"
seatd check "$work/dispatch.plan" >"$work/check.json"
cd "$work"
for input in ab-123 ab-12; do
  printed=$(printf '{"label":"%s"}\n' "$input" | tr a-z A-Z)
  if printf '%s\n' "$printed" | grep -Exq '^\{"LABEL":"[A-Z]{2}-[0-9]{3}"\}$'; then
    verdict=label.valid
  else
    code=$?
    [ "$code" -eq 1 ] || exit "$code"
    verdict=label.invalid
  fi
  cat >"$input.json" <<JSON
{"subject":"$input","reports":[
  {"application":"print-$input","outcome":"label.prepared","fields":$printed},
  {"application":"scan-$input","outcome":"$verdict","fields":{}}
]}
JSON
  seatd test dispatch.plan "$input.json" >"$input.history"
  seatd replay dispatch.plan "$input.history" >"$input.result"
  bun -e '
    const [input, verdict] = Bun.argv.slice(1);
    const { values, disposition } = await Bun.file(input + ".result").json();
    const expected = input === "ab-123" ? "success" : "failure";
    if (disposition !== expected || values.cleaned !== input.toUpperCase())
      throw Error("Unexpected dispatch result for " + input);
    console.log([input, values.cleaned, verdict, disposition].join(" → "));
  ' "$input" "$verdict"
done
