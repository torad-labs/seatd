import { buildProgram } from "@seatd/program/compiler";
import type { ProgramPlan } from "@seatd/program/reactions";
import type { Rule } from "@seatd/signals";
import { editorCheckpoint } from "./_review-policy.ts";

function patchChecks(): readonly Rule[] {
  const isolated = { via: "operation.decision", role: "editor", policy: "isolated@1" } as const;
  return [
    {
      on: "build.finished",
      issuer: "workspace",
      suite: "compile@1",
      translate: Object.fromEntries([
        ["OK", "pass"],
        ["TYPE_ERROR", "fail"],
      ]),
      label: "build@1",
      values: { pass: 1, fail: 0 },
      credit: isolated,
    },
    {
      on: "regression.checked",
      issuer: "workspace",
      suite: "repro@1",
      translate: Object.fromEntries([["REPRODUCED", "regressed"]]),
      label: "regression@1",
      values: { regressed: -1 },
      credit: isolated,
    },
    {
      on: "comparison.checked",
      issuer: "workspace",
      suite: "pair@1",
      translate: Object.fromEntries([
        ["MATCH", "equivalent"],
        ["MISMATCH", "different"],
      ]),
      label: "agreement@1",
      values: { equivalent: 1, different: 0 },
      credit: { ...isolated, policy: "weighted@1", weights: { $contributor: 1, $subject: 3 } },
    },
    {
      on: "comparison.checked",
      issuer: "workspace",
      suite: "pair@1",
      translate: Object.fromEntries([
        ["MATCH", "checked"],
        ["MISMATCH", "checked"],
      ]),
      label: "coverage@1",
      values: { checked: 1 },
      credit: { ...isolated, policy: "weighted@1", weights: { $contributor: 1, $subject: 3 } },
    },
  ];
}

const peer = Bun.fileURLToPath(new URL("./_automatic-credit-peer.ts", import.meta.url));

async function repair(home: string, enabled = true): Promise<ProgramPlan> {
  const path = `${home}/repair.ts`;
  const config = JSON.stringify({
    cmd: [process.execPath, peer, home],
    ...(enabled && { signals: patchChecks() }),
    io: "jsonl",
    workspace: "shared",
    cwd: home,
  });
  await Bun.write(
    path,
    `
import { cap, choose, on, port, program, reduce, stop } from "@seatd/program";

const subject = { subject:"string" };
const pair = { ...subject, contributor:"string" };
const report = { ...subject, code:"string", suite:"string", split:"string",
  proposed:"string",applied:"string",baselineClean:"boolean",completeContributors:"boolean",
  unassisted:"boolean" };
const Ready = port("candidate.ready", { baseline:"string", patch:"string" });
const Built = port("build.finished", { ...report, next:"string", complete:"boolean", checked:"boolean" });
const Regression = port("regression.checked", report);
const Compared = port("comparison.checked", { ...report, contributor:"string" });
const Done = port("repair.complete", subject);
const Proposal = port("proposal");
const edit = { ...subject, patch:"string" };
const workspace = cap.program("workspace", { ...${config}, actions:{
  open:{ input:{}, outcomes:{"candidate.ready":Ready.schema} },
  propose:{ input:edit, outcomes:{"candidate.ready":Ready.schema} },
  edit:{ input:edit, outcomes:{"build.finished":Built.schema} },
  regression:{ input:pair, outcomes:{"regression.checked":Regression.schema} },
  combine:{ input:pair, outcomes:{"comparison.checked":Compared.schema} },
  recheck:{ input:subject, outcomes:{"build.finished":Built.schema} },
  finish:{ input:subject, outcomes:{"repair.complete":Done.schema} },
}});

export default program({
  name:"repair", caps:[workspace], timeoutMs:60000, limit:12,
  policy:{rule:"author",role:"editor",checkpoint:${JSON.stringify(editorCheckpoint)},mode:"model",visible:["diagnostic"],limit:3},
  initial:{base:"", rejected:"", accepted:"", finalTree:"", diagnostic:""},
  rules:[
    on({when:"program.started",requests:[workspace.actions.open]},()=>workspace.actions.open({})),
    reduce(Ready,(_,candidate)=>({base:candidate.baseline})),
    on({id:"author",when:Ready,reads:["diagnostic"],chooses:[Proposal],requests:[workspace.actions.edit]},
      candidate=>choose(Proposal,{context:["diagnostic"],options:{
        text:workspace.actions.edit({subject:candidate.baseline,patch:"text"}),
        empty:workspace.actions.edit({subject:candidate.baseline,patch:"empty"}),
        zero:workspace.actions.edit({subject:candidate.baseline,patch:"zero"}),
      }})),
    reduce(Built,(state,result)=>({
      diagnostic:result.code,
      rejected:!result.checked && result.code==="TYPE_ERROR" ? result.subject : state.rejected,
      accepted:!result.complete && result.code==="OK" ? result.subject : state.accepted,
      finalTree:result.complete && !result.checked ? result.subject : state.finalTree,
    })),
    on({when:Built,reads:["base","accepted","finalTree"],
        requests:[workspace.actions.finish,workspace.actions.regression,workspace.actions.propose]},
      (result,ctx)=>result.checked ? workspace.actions.finish({subject:ctx.state.finalTree})
        : result.complete ? workspace.actions.regression({subject:ctx.state.accepted,contributor:ctx.state.base})
        : workspace.actions.propose({subject:ctx.state.base,patch:result.next})),
    on({when:Regression,reads:["rejected"],requests:[workspace.actions.combine]},
      (result,ctx)=>workspace.actions.combine({subject:result.subject,contributor:ctx.state.rejected})),
    on({when:Compared,requests:[workspace.actions.recheck]},
      result=>workspace.actions.recheck({subject:result.subject})),
    on({when:Done,stops:["success"]},result=>stop("success",result)),
  ],
});
`,
  );
  return await buildProgram(path);
}

export { repair };
