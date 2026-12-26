# First run: check a label

Accept a shipping label only if it starts with two uppercase letters and a dash followed by three digits. The workflow decides what to do with the verdict. A separate program reads the label and supplies it. Start with a recorded verdict, then replace it with a real check.

Use a new Bash shell with the current Seatd package and Bun 1.4.5 on PATH. Keep the package together, including its workflow executable. No repository checkout, running daemon, service credentials or SDK install is needed. Use the same shell for every block. Each run gets a new ID; start over with a fresh folder to repeat the lab.

## Write the program and its contract

```sh
set -eu
umask 077
work=$(mktemp -d)
cd "$work"
printf 'Working in %s\n' "$work"
seatd workflow --help
cat >label.ts <<'TS'
import { program, reduce, on } from "@seatd/workflow/program";

export default program({
  name: "labels",
  initial: { code: "" },
  reducers: [
    reduce({ id: "load", when: "program.started" }, { code: "subject" }),
  ],
  rules: [
    on({ id: "ask", when: "program.started" },
       ({ request }) => request("scan", { label: "code" })),
    on({ id: "accept", when: "label.valid" }, ({ stop }) => stop("success")),
    on({ id: "reject", when: "label.invalid" }, ({ stop }) => stop("failure")),
  ],
});
TS
cat >spec.json <<'JSON'
{
  "action":"scan", "timeoutMs":120000,
  "contract":{
    "scope":"shipping", "limit":1, "proof":"label.valid",
    "effects":{"scan":{
      "input":{"label":"string"},
      "outcomes":{"label.valid":{}, "label.invalid":{}}
    }}
  }
}
JSON
seatd workflow build label.ts --spec spec.json -o label.plan
seatd workflow check label.plan --spec spec.json
```

Look for `ok: true` in the JSON. The string `"code"` in the request is a **state key**, not the text to scan. The reducer fills it from the subject before the controller runs. The objective allows one request and names the only successful proof. Build runs trusted TypeScript; keep the JSON objective under the caller's control.

## Get the first result without a worker

```sh
cat >case.json <<'JSON'
{"subject":"AB-123","reports":[
  {"application":"scan1","outcome":"label.valid","fields":{}}
]}
JSON
seatd workflow test label.plan case.json --spec spec.json >history.json
seatd workflow replay label.plan history.json --spec spec.json >decision.json
bun -e 'const c=await Bun.file("decision.json").json(); console.log(c.phase,c.disposition,c.values.code)'
```

Expected: `closed success AB-123`. Test supplies the report in order. Replay recomputes the decision from the history, not the fixture. This proves that a valid report takes the intended branch, not that the label was actually checked.

## Replace the fixture with an executable

The offline writer stores the request before handing it to the winning caller. This small adapter reads that caller's JSON response. It computes the verdict locally, gives this application a unique ID and returns the original request without reconstructing it.

```sh
cat >scan.js <<'JS'
const { dispatch: request } = await Bun.file(process.argv[2]).json();
if (request?.action !== "scan") throw Error("No new scan to perform");
const { label } = JSON.parse(request.payload).arguments;
const outcome = /^[A-Z]{2}-[0-9]{3}$/.test(label) ? "label.valid" : "label.invalid";
console.log(JSON.stringify({request, application:crypto.randomUUID(), outcome, fields:{}}));
JS
root="$work/store"
wf() { seatd workflow --program-root "$root" "$@"; }
scan() {
  wf run label.plan "$2" --spec spec.json --id "$1" >"$1.start"
  bun scan.js "$1.start" >"$1.receipt"
  wf answer "$1" "$1.receipt" >"$1.answer"
  wf show "$1" >"$1.show"
  bun -e 'const {cut}=await Bun.file(process.argv[1]).json();
    console.log(cut.values.code,cut.phase,cut.disposition)' "$1.show"
}
scan good AB-123
scan bad typo
```

Expected:

```text
AB-123 closed success
typo closed failure
```

Both commands should complete normally. A business failure is a recorded decision, not a broken CLI. Compare `good.start` with `good.receipt` and `bad.receipt`. For an irreversible operation, also keep a durable record indexed by run and operation at the destination. A fresh UUID by itself cannot prevent a duplicate write.

## Lose the response, not the evidence

Imagine the adapter finished but the caller stopped before submitting its receipt. Recover using the saved evidence. Then simulate a different crash with no evidence at all.

```sh
wf run label.plan CD-456 --spec spec.json --id saved >saved.start
bun scan.js saved.start >saved.receipt
wf recover saved saved.receipt >saved.result
wf run label.plan EF-789 --spec spec.json --id lost >lost.start
wf recover lost >lost.result
for id in saved lost; do
  wf replay "$id" >"$id.replay"
  bun -e 'console.log((await Bun.file(process.argv[1]).json()).disposition)' "$id.replay"
done
```

Expect `success` then `uncertain`. The second claim could have reached the checker. Recording uncertainty is a deliberate resolution, not a status query. Use `show` first in real operations. Never feed an inspected request back into the adapter.

When finished, remove only this disposable workspace:

```sh
cd /
rm -r -- "${work:?}"
```

---

[Overview](Programming.md) · [Language](Language.md)
