import { expect, test } from "bun:test";
import { cap, scope } from "@seatd/program/capabilities";
import { on, program, reduce } from "@seatd/program/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { PEER } from "./_cluster-capabilities.ts";
import { peer } from "./_delayed-review.ts";
import { isolated, LIMIT_MS, snapshot } from "./_program-session.ts";
import { applications, applied, launch } from "./_settlement.ts";

const timeoutMs = 75_000;
const cleanupMs = 3000;
// The cluster teardown floor is ten seconds. This peer is still fulfilling
// the original request, not cleaning up; only its admission deadline applies.
const holdMs = 12_000;

function reviewPlan(home: string, custom: boolean): ProgramPlan {
  const adapter = custom ? JSON.stringify({ kind: "executable", argv: [process.execPath, PEER, "checker-adapter"] }) : "jsonl";
  const caps = [cap.endpoint("reviewer", {
    kind: "pipe-tool", mode: "exclusive", endpoint: {
      template: { id: "reviewer", cwd: home, workspace: "isolated",
        argv: [process.execPath, peer, home], adapter, ...(!custom && { io: "jsonl" as const }) },
      catalog: { adapter: custom ? "gate1-checker" : "seatd:jsonl", revision: "1" },
      actions: ["verify"], cleanupMs,
    },
  })];
  const scopes = [scope.keyed("updates", { keyField: "head", policy: "replace-by-key", events: ["revision"] })];
  return compileProgram(program({
    name: "review", initial: { head: "ready" }, caps, scopes,
    reducers: [reduce({ id: "select", when: "revision" }, { head: "head" })],
    rules: [
      on({ id: "open", when: "program.started" }, ({ request }) => request("reviewer.verify", { head: "head" })),
      on({ id: "wait", when: "Ready" }, ({ awakeable, stop }) =>
        awakeable("revision", { deadlineMs: timeoutMs, onExpire: stop("failure") })),
      on({ id: "review", when: "revision" }, ({ request }) => request("reviewer.verify", { head: "head" })),
      on({ id: "done", when: "Reviewed" }, ({ stop }) => stop("success")),
    ],
  }), { caps, timeoutMs, action: "reviewer.verify", contract: {
    scope: "review", proof: "Reviewed", limit: 4, awakeables: { revision: { head: "string" } },
    effects: { "reviewer.verify": { input: { head: "string" }, outcomes: { Ready: { head: "string" }, Reviewed: { head: "string" } } } },
  } });
}

for (const custom of [false, true]) {
  test(`a slow ${custom ? "custom adapter" : "JSONL"} result stays with its displaced key beyond cleanup time`, async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { programs } = daemon.host;
    const { home } = daemon.place;
    const plan = reviewPlan(home, custom);
    const id = "preview";
    const other = "independent";
    const turn = (run: string, head: string) => ({
      id: run, key: head, eventId: head, event: "revision", scope: "updates", payload: { head },
    });
    await programs.run(launch(id, plan));
    await programs.run(launch(other, plan));
    const first = programs.keyed(turn(id, "old"), { timeoutMs: LIMIT_MS });
    await applied(home, "old");
    const prior = await snapshot(daemon, id);
    const replacement = programs.keyed(turn(id, "current"), { timeoutMs: LIMIT_MS });
    const results = Promise.allSettled([first, replacement]);
    try {
      await programs.keyed(turn(other, "sibling"), { timeoutMs: LIMIT_MS });
      expect((await snapshot(daemon, other)).cut.disposition).toBe("success");
      await new Promise<void>((resolve) => setTimeout(resolve, holdMs));
      const held = await snapshot(daemon, id);
      expect(held.cut.keyedScopes?.updates?.activeKey).toBe("current");
      expect(held.endpoint.fault).toBeUndefined();
      expect(await applications(home, "current")).toHaveLength(0);
    } finally {
      await Bun.write(`${home}/release`, "answer");
      await results;
    }
    await replacement;
    const { cut, history } = await snapshot(daemon, id);
    expect(cut).toMatchObject({ disposition: "success", cleanup: "proven", receipt: { fields: { head: "current" } } });
    expect(history.entries.filter(({ input }) => input.kind === "lateReceipt")).toMatchObject([
      { input: { dispatch: prior.cut.cause, receipt: { request: prior.cut.request, fields: { head: "old" } } } },
    ]);
    const next = await session.restart();
    await next.host.programs.keyed(turn(id, "current"));
    expect(await next.host.replayProgram({ id })).toEqual(cut);
    for (const head of ["old", "current", "sibling"]) {
      expect(await applications(home, head)).toHaveLength(1);
    }
  }, LIMIT_MS);
}
