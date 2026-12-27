import { expect, test } from "bun:test";
import { buildProgram } from "@seatd/program/compiler";
import { compileProgram, type Endpoint, type ProgramPlan } from "@seatd/program/reactions";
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

function singleEndpoint(endpoint: Endpoint, shouldRedirect = false): ProgramPlan {
  const reviewed = "Reviewed";
  const review = { caller: true, input: {}, outcomes: { [reviewed]: {} } } as const;
  return compileProgram(
    {
      name: "single",
      initial: {},
      reducers: [],
      rules: [
        {
          id: "begin",
          when: "program.started",
          intent: { kind: "request", action: "review", caller: true, reads: {} },
        },
        { id: "measure", when: "Reviewed", intent: { kind: "request", action: "measure", reads: {} } },
        { id: "done", when: "measure.ok", intent: { kind: "stop", disposition: "success" } },
      ],
    },
    {
      action: "review",
      timeoutMs: 60_000,
      endpoint,
      ...(shouldRedirect && { routes: [{ action: "review", redirect: "delegate" }] }),
      contract: {
        scope: "single",
        proof: "measure.ok",
        limit: 2,
        effects: {
          review,
          ...(shouldRedirect && { delegate: review }),
          measure: { input: {}, outcomes: { "measure.ok": {} } },
        },
      },
    },
  );
}

test(
  "a single endpoint handles measure after caller review without owning review or its redirect",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home } = daemon.place;
    const endpoint: Endpoint = {
      template: {
        id: "tool",
        workspace: "isolated",
        cwd: home,
        argv: [process.execPath, peer, home, "none"],
        adapter: "jsonl",
        io: "jsonl",
      },
      actions: ["measure"],
      catalog: { adapter: "seatd:jsonl", revision: "1" },
      cleanupMs: 5000,
    };
    expect(() => singleEndpoint({ ...endpoint, actions: ["measure", "review"] })).toThrow();
    expect(singleEndpoint(endpoint, true).endpoint?.actions).toEqual(["measure"]);
    const id = "single";
    const { programs } = daemon.host;
    const review = dispatch(await programs.run(launch(id, singleEndpoint(endpoint))));
    expect(review.action).toBe("review");
    expect(await applications(home, "measure")).toHaveLength(0);
    const receipt = {
      request: JSON.parse(JSON.stringify(review)),
      application: "reviewed",
      outcome: "Reviewed",
      fields: {},
    };
    await programs.answer({ id, receipt });
    expect((await snapshot(daemon, id)).cut).toMatchObject({ disposition: "success", cleanup: "proven" });
    await programs.answer({ id, receipt });
    expect(await applications(home, "measure")).toHaveLength(1);
    expect(await applications(home, "review")).toHaveLength(0);
  },
  LIMIT_MS,
);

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
