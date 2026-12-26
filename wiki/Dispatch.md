# Dispatch: run two programs and explain a rejection

A warehouse accepts a parcel ID only after two steps. Normalize the incoming label with `tr`, then validate the **result** with `grep`. The original input never goes straight to the validator. Seatd records the decision between the two programs, so you can tell which step ran, what it returned and why the shipment stopped.

## Take the short path

From the repository root, with the current packaged `seatd` on PATH, Bun 1.4.5, Bash, `tr` and `grep`:

```sh
bash examples/workflows/dispatch.sh
```

No daemon, network, system service or running seat is needed. The script builds in a new private temporary directory and removes that directory on exit. If you're reading offline without a checkout, copy the complete script below instead.

```text
ab-123 → AB-123 → label.valid → success
ab-12 → AB-12 → label.invalid → failure
```

One missing digit changes which controller runs. Both programs actually execute for each parcel. The script replays each recorded decision and checks the result before printing it.

## Trace the handoff

```text
Input     Seatd rule                 Local program
ab-12  →  remember raw label
          request normalize    ───→  tr a-z A-Z
          label.prepared       ←───  AB-12
          remember cleaned label
          request validate     ───→  grep -E ...
          label.invalid        ←───  exit 1 (no match)
          stop: failure
```

The adapter maps an exit status of 1 to a business result. A missing executable or a `grep` error is different: the adapter stops rather than inventing a verdict. The lab intentionally cleans up even on error. Keep the store and application ledger for real work.

## Complete script

The caller supplies the allowed effects, input types, outcomes, budget and final proof. The TypeScript builds a table of decisions; it does not invoke a shell. The Bun adapter passes data on stdin to fixed argument arrays. Only a newly returned `dispatch` can start an executable.

```sh
#!/usr/bin/env bash
set -eu
umask 077
work=$(mktemp -d)
trap 'rm -r -- "$work"' EXIT
cd "$work"
export LC_ALL=C
cat >dispatch.ts <<'TS'
import { program, reduce, on } from "@seatd/workflow/program";
export default program({
  name: "dispatch",
  initial: { raw: "", cleaned: "" },
  reducers: [
    reduce({id:"load", when:"program.started"}, {raw:"subject"}),
    reduce({id:"save", when:"label.prepared"}, {cleaned:"text"}),
  ],
  rules: [
    on({id:"prepare", when:"program.started"},
       ({request}) => request("normalize", {label:"raw"})),
    on({id:"check", when:"label.prepared"},
       ({request}) => request("validate", {label:"cleaned"})),
    on({id:"pass", when:"label.valid"}, ({stop}) => stop("success")),
    on({id:"reject", when:"label.invalid"}, ({stop}) => stop("failure")),
  ],
});
TS
cat >spec.json <<'JSON'
{
  "action":"normalize", "timeoutMs":60000,
  "contract":{
    "scope":"depot", "limit":2, "proof":"label.valid",
    "effects":{
      "normalize":{"input":{"label":"string"},
                   "outcomes":{"label.prepared":{"text":"string"}}},
      "validate":{"input":{"label":"string"},
                  "outcomes":{"label.valid":{}, "label.invalid":{}}}
    }
  }
}
JSON
seatd workflow build dispatch.ts --spec spec.json -o dispatch.plan >build.json
seatd workflow check dispatch.plan --spec spec.json >check.json
cat >driver.js <<'JS'
import assert from "node:assert/strict";
function run(argv, input, allowed=[0]) {
  const p = Bun.spawnSync(argv, {
    stdin:new TextEncoder().encode(input), stdout:"pipe", stderr:"pipe",
  });
  if (!allowed.includes(p.exitCode)) throw Error(argv[0]+": "+p.stderr.toString());
  return p;
}
function wf(...args) {
  const p = run(["seatd","workflow","--program-root",process.cwd()+"/store",...args], "");
  return JSON.parse(p.stdout.toString());
}
function apply(request) {
  const {label} = JSON.parse(request.payload).arguments;
  const application = crypto.randomUUID();
  if (request.action === "normalize") {
    const text = run(["tr","a-z","A-Z"],label).stdout.toString();
    return {request,application,outcome:"label.prepared",fields:{text}};
  }
  assert.equal(request.action,"validate");
  const p = run(["grep","-E","^[A-Z]{2}-[0-9]{3}$"],label+"\n",[0,1]);
  const outcome = p.exitCode === 0 ? "label.valid" : "label.invalid";
  return {request,application,outcome,fields:{}};
}
for (const [id,input,expected] of [["first","ab-123","success"],["second","ab-12","failure"]]) {
  let reply = wf("run","dispatch.plan",input,"--spec","spec.json","--id",id);
  let receipt;
  for (const action of ["normalize","validate"]) {
    assert.equal(reply.dispatch?.action,action);
    receipt = apply(reply.dispatch);
    const file = id+"-"+action+".json";
    await Bun.write(file, JSON.stringify(receipt));
    reply = wf("answer",id,file);
  }
  const {cut} = wf("show",id);
  assert.equal(cut.disposition,expected);
  assert.equal(wf("replay",id).disposition,expected);
  console.log([input,cut.values.cleaned,receipt.outcome,cut.disposition].join(" → "));
}
JS
bun driver.js
```

## Change one thing

In a copy, change `ab-12` to `xy-987` and its expectation to `success`. You should see `XY-987` and a second valid result. Leave the expectation unchanged to see the assertion catch a mismatch. The adapter is deliberately for the two single-line examples; a production label reader should reject embedded newlines before using a line-oriented matcher.

## Where the guarantee ends

A shell pipeline is simpler if all you need is text transformation. Seatd earns its place when the next step depends on a verified outcome and a later operator needs to reconstruct the decision. A report carries the original request and application ID. A transport acknowledgement cannot replace it.

The local driver owns process launch and the truth of each report. Its random IDs are not a durable deduplication mechanism. Before replacing a read-only check with a write, keep application evidence by run and operation at the destination. After interruption, look it up instead of resending. Try [a lost reply](First-Run.md) or let [a managed endpoint](Managed-Lab.md) own the execution.

[Handbook](Home.md) · [Learn the language](Programming.md) · [Inspect and recover](Operations.md)
