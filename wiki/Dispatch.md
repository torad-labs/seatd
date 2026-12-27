# Dispatch: why did a label fail?

A printer uppercases the label. A scanner accepts two letters, a hyphen and three digits. Both **AB-123** and **AB-12** print, but only the first label can ship. The program must see a scanner result before it can succeed.

Open [dispatch.ts](https://github.com/torad-labs/seatd/blob/main/examples/programs/dispatch.ts). Each command gets one JSON line on stdin. The printer uses `tr`, so it uppercases the key as well as the value. Its output port and the scanner input agree on `LABEL`. The rule requests validation only after that fact arrives. A printer failure takes a different path from a rejected label.

## Rehearse without a daemon

Run `bash examples/workflows/dispatch.sh` from the checkout with the matching CLI, Bun, Bash, tr and grep. This is the complete script. It runs the two utilities locally to produce reports, then simulates and replays the program. It never opens a live root.

```sh
#!/usr/bin/env bash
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
```

```text
ab-123 → AB-123 → label.valid → success
ab-12 → AB-12 → label.invalid → failure
```

A rehearsal supplies evidence instead of launching workers. To have Seatd run the commands itself, use the [managed lab](Managed-Lab.md). If the scanner disappears without returning a result, neither outcome is justified. See [recovery](First-Run.md).
