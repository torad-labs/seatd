#!/usr/bin/env bash
# Generated from wiki/Dispatch.md by docs/render-handbook.sh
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
