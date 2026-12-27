import { expect, test } from "bun:test";
import { on, program } from "@seatd/program/program";
import { compileProgram, type ReactionPlan } from "@seatd/program/reactions";
import { isolated, LIMIT_MS, snapshot } from "./_program-session.ts";
import { applications, launch, setup } from "./_settlement.ts";

const timeoutMs = 60_000;
const denied = "grade.denied";

function cleanupPlan(home: string, isRefused: boolean): ReactionPlan {
  const { caps = [] } = setup(home, "none");
  const clusters = [
    {
      name: "meter",
      caps: ["tool"],
      wires: [],
      drainOrder: ["tool"],
      budget: { maxActions: 1, timeoutMs },
    },
  ];
  return compileProgram(
    program({
      name: "request-cleanup",
      initial: {},
      reducers: [],
      caps,
      clusters,
      rules: [
        on({ id: "begin", when: "program.started" }, ({ request }) => request("tool.measure", {})),
        on({ id: "acquired", when: "measure.ok" }, ({ emit, onExit }) =>
          emit("ready", { onExit: [onExit("tool.release", { cap: "tool" })] }),
        ),
        on({ id: "grade", when: "ready" }, ({ request, onExit }) =>
          request("tool.grade", {}, { onExit: [onExit("tool.archiveProof", { cap: "tool" })] }),
        ),
        on({ id: "finish", when: "grade.ok" }, ({ stop }) => stop("failure")),
        on({ id: "complete", when: "complete.ok" }, ({ stop }) => stop("success")),
        on({ id: "refused", when: denied }, ({ stop }) => stop("failure")),
      ],
    }),
    {
      action: "tool.measure",
      timeoutMs,
      caps,
      clusters,
      ...(isRefused && { routes: [{ action: "tool.grade", forbid: true as const, refusal: denied }] }),
      contract: {
        scope: "trial",
        limit: 4,
        proof: "complete.ok",
        emits: { ready: {} },
        effects: {
          "tool.measure": { input: {}, outcomes: { "measure.ok": {}, "complete.ok": {} } },
          "tool.grade": { input: {}, outcomes: { "grade.ok": {}, [denied]: { reason: "string" } } },
        },
      },
    },
  );
}

for (const expected of [
  { disposition: "failure", event: denied, forbidden: "tool.grade" },
  { disposition: "exhausted" },
]) {
  const { disposition } = expected;
  test(
    `an unissued request preserves cleanup from the preceding emit on ${disposition}`,
    async () => {
      await using resources = new AsyncDisposableStack();
      const { daemon } = await isolated(resources);
      const { home } = daemon.place;
      const id = "request-cleanup";
      await daemon.host.programs.run(launch(id, cleanupPlan(home, disposition === "failure")));
      const { cut } = await snapshot(daemon, id);
      expect(cut).toMatchObject({ disposition, cleanup: "proven" });
      expect(cut).toMatchObject(expected);
      expect(await applications(home, "release")).toHaveLength(1);
      expect(await applications(home, "grade")).toHaveLength(0);
      expect(await applications(home, "archiveProof")).toHaveLength(0);
      expect(await daemon.host.replayProgram({ id })).toEqual(JSON.parse(JSON.stringify(cut)));
      expect(await applications(home, "release")).toHaveLength(1);
    },
    LIMIT_MS,
  );
}
