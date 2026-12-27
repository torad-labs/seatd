# First run and recovery

From the checkout, put each rehearsal in a new directory. Build once to make the plan and its source map easy to compare. A normal launch does not require either file.

```sh
out=$(mktemp -d)
seatd build examples/programs/dispatch.ts -o "$out/labels.plan" --map "$out/map.json"
seatd check "$out/labels.plan"
seatd test "$out/labels.plan" examples/programs/valid.json >"$out/history.json"
seatd replay "$out/labels.plan" "$out/history.json"
```

The final disposition should be **success**, with `cleaned` equal to `AB-123`. Repeat the last two commands with `invalid.json` and a new history file. You should see **failure** and `AB-12`. The difference is in the scanner report, not a different program.

## Replace the fixture with a running program

Use a [private daemon root](Managed-Lab.md) and a fresh ID. The source and compiled plan are alternative inputs; do not submit both for the same job.

```sh
seatd --root "$ROOT" run "$out/labels.plan" ab-123 --id shipment7
seatd --root "$ROOT" inspect shipment7
seatd --root "$ROOT" replay shipment7
```

Admission can return before the scanner finishes. Follow the operation from the printer receipt through the validation request. A successful process launch is not a scanner verdict.

## Lose the response, not the evidence

Suppose the connection closes after you send the request. Look up **shipment7**, not a new ID. If the journal contains the accepted result, use it. If the scanner accepted work but no result was recorded, ask its owner for the original operation and version. Reconcile that receipt before allowing any write to repeat. If the owner cannot prove the outcome, keep the uncertainty visible.

Replay never calls the scanner. A missing fact remains missing. Preserve the matching plan, history and destination records together; a different plan cannot explain this run. See [Operations](Operations.md).
