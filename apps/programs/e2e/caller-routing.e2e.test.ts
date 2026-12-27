import { expect, test } from "bun:test";
import { buildProgram } from "@seatd/program/compiler";
import type { Request } from "../src/run/reactions.policy.ts";
import { isolated, LIMIT_MS, snapshot } from "./_program-session.ts";
import { applications, launch } from "./_settlement.ts";
import { peer } from "./_settlement-peer.ts";

function source(home: string): string {
  return `
import { cap, callerAction, on, program, stop } from "@seatd/program";
const tool=cap.program("tool",{
  cwd:${JSON.stringify(home)},cmd:${JSON.stringify([process.execPath, peer, home, "none"])},io:"jsonl",
  actions:{measure:{input:{},outcomes:{"measure.ok":{}}}}
});
const review=callerAction("review",{});
const approve=callerAction("approve",{});
export default program({name:"review",caps:[tool],limit:4,timeoutMs:60000,
  effects:{review:{input:{},outcomes:{Reviewed:{}}},approve:{input:{},outcomes:{Approved:{}}}},
  rules:[
    on({when:"program.started",requests:[review]},()=>review({})),
    on({when:"Reviewed",requests:[tool.actions.measure]},()=>tool.actions.measure({})),
    on({when:"measure.ok",requests:[approve]},()=>approve({})),
    on({when:"Approved",stops:["success"]},()=>stop("success"))
  ]});`;
}

function dispatch(reply: unknown): Request {
  const parsed: { dispatch?: Request } = JSON.parse(JSON.stringify(reply));
  if (!parsed.dispatch) {
    throw new Error("Expected a caller dispatch");
  }
  return parsed.dispatch;
}

async function forgeReceipt(daemon: Parameters<typeof snapshot>[0], id: string): Promise<unknown> {
  const { history } = await snapshot(daemon, id);
  const measurement = history.entries.find(
    ({ input, cut }) => input.kind === "dispatch" && cut.request?.action === "tool.measure",
  )?.cut.request;
  if (!measurement) {
    throw new Error("Missing endpoint dispatch");
  }
  return daemon.host.programs.answer({
    id,
    receipt: {
      request: JSON.parse(JSON.stringify(measurement)),
      application: "forged",
      outcome: "measure.ok",
      fields: {},
    },
  });
}

test(
  "a caller action colliding with a bare tool name cannot be compiled into a seat action",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home } = daemon.place;
    const path = `${home}/collision.ts`;
    const ambiguous = `
import { cap, callerAction, on, program, stop } from "@seatd/program";
const tool=cap.program("tool",{io:"jsonl",cwd:${JSON.stringify(home)},
  cmd:${JSON.stringify([process.execPath, peer, home, "none"])},
  actions:{measure:{input:{},outcomes:{Measured:{}}}}});
const read=callerAction("measure",{});
export default program({name:"collision",caps:[tool],effects:{measure:{input:{},outcomes:{Reviewed:{}}}},
  rules:[on({when:"program.started",requests:[read]},()=>read({})),
    on({when:"Reviewed",requests:[tool.actions.measure]},()=>tool.actions.measure({})),
    on({when:"Measured",stops:["success"]},()=>stop("success"))]});`;
    await Bun.write(path, ambiguous);
    await expect(buildProgram(path)).rejects.toThrow("conflicts with a capability");
    expect(await applications(home, "measure")).toHaveLength(0);
  },
  LIMIT_MS,
);

test(
  "a mixed run delivers only caller requests, keeps a claimed request across restart and rejects forged seat receipts",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home } = daemon.place;
    const id = "review";
    const path = `${home}/mixed.ts`;
    await Bun.write(path, source(home));
    const plan = await buildProgram(path);
    const start = launch(id, plan);
    const review = dispatch(await daemon.host.programs.run(start));
    expect(review.action).toBe("review");
    expect(await daemon.host.programs.run(start)).not.toHaveProperty("dispatch");
    expect(await applications(home, "measure")).toHaveLength(0);
    const reopened = await session.restart();
    const { programs } = reopened.host;
    expect(await programs.recover({ id })).not.toHaveProperty("dispatch");
    const receipt = {
      request: JSON.parse(JSON.stringify(review)),
      application: "reviewed",
      outcome: "Reviewed",
      fields: {},
    };
    await expect(
      programs.answer({ id, receipt: { ...receipt, request: { ...receipt.request, payload: "other" } } }),
    ).rejects.toThrow();
    const approve = dispatch(await programs.answer({ id, receipt }));
    expect(approve.action).toBe("approve");
    expect(await programs.answer({ id, receipt })).not.toHaveProperty("dispatch");
    await expect(forgeReceipt(reopened, id)).rejects.toThrow("bound endpoint");
    const approved = {
      request: JSON.parse(JSON.stringify(approve)),
      application: "accepted",
      outcome: "Approved",
      fields: {},
    };
    await programs.answer({ id, receipt: approved });
    const after = await snapshot(reopened, id);
    expect(after.cut).toMatchObject({ disposition: "success", cleanup: "proven" });
    await programs.answer({ id, receipt: approved });
    expect((await snapshot(reopened, id)).history).toEqual(after.history);
    expect(await reopened.host.replayProgram({ id })).toEqual(JSON.parse(JSON.stringify(after.cut)));
    expect(await applications(home, "measure")).toHaveLength(1);
    expect(await applications(home, "review")).toHaveLength(0);
    expect(await applications(home, "approve")).toHaveLength(0);
  },
  LIMIT_MS,
);
