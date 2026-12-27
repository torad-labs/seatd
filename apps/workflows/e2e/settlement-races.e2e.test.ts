import { expect, test } from "bun:test";
import type { Cut, History } from "../src/run/reactions.policy.ts";
import { isolated, LIMIT_MS, snapshot } from "./_program-session.ts";
import { applications, applied, launch, observation, observed, setup, subject } from "./_settlement.ts";

function evidence(cut: Cut, history: History, gate: string): { actual: unknown; expected: object } {
  if (gate === "release") {
    return {
      actual: cut.finalizers?.map((entry) => entry.receipt?.outcome),
      expected: ["archiveProof.ok", "release.ok"],
    };
  }
  return {
    actual: history.entries.filter(({ input }) => input.kind === "lateReceipt"),
    expected: [{ input: { receipt: { outcome: `${gate}.ok` } } }],
  };
}
const changes = [
  { id: "branch", reason: "superseded", version: 2, isPositive: true },
  { id: "permission", reason: "withdrawn", version: 1, isPositive: false },
  { id: "rating", reason: "corrected", version: 1, isPositive: true },
] as const;

for (const change of changes) {
  for (const gate of ["measure", "grade", "release"]) {
    test(
      `managed ${change.reason} during ${gate} fences success across daemon restart`,
      async () => {
        await using resources = new AsyncDisposableStack();
        const session = await isolated(resources);
        const { daemon } = session;
        const { home } = daemon.place;
        const id = "review";
        const { programs } = daemon.host;
        const first = observation(change.id);
        const newer = {
          ...first,
          sequence: 2,
          reference: "new",
          version: change.version,
          isPositive: change.isPositive,
        };
        const started = await programs.run(launch(id, setup(home, gate, change.id)));
        expect(started).toMatchObject({ cut: { phase: "waiting" } });
        const original = programs.observe({ id, observation: first });
        await applied(home, gate);
        const correction = programs.observe({ id, observation: newer });
        await observed(daemon, id, "invalidated");
        let writer = daemon;
        if (gate === "measure") {
          const interrupted = Promise.allSettled([original, correction]);
          writer = await session.restart();
          await interrupted;
        }
        await Bun.write(`${home}/resume`, "continue");
        if (writer === daemon) {
          await Promise.all([original, correction]);
        } else {
          // Join the writer started during recovery. A WAL change can precede
          // visibility of the final commit on a second SQLite connection.
          await writer.host.programs.recover({ id }, { timeoutMs: LIMIT_MS });
        }
        const { cut, history, endpoint } = await snapshot(writer, id);
        expect(endpoint.fault).toBeUndefined();
        expect(cut).toMatchObject({
          phase: "closed",
          disposition: "invalidated",
          invalidated: change.reason,
        });
        expect(cut.cleanup).toBe("proven");
        const { actual, expected } = evidence(cut, history, gate);
        expect(actual).toMatchObject(expected);
        const recovered = await session.restart();
        expect(await recovered.host.programs.observe({ id, observation: newer })).toMatchObject({
          proofRevision: { state: "invalidated", ordinal: 1, input: { reason: change.reason } },
        });
        expect(await recovered.host.replayProgram({ id })).toEqual(JSON.parse(JSON.stringify(cut)));
        expect(await applications(home, gate)).toHaveLength(1);
      },
      LIMIT_MS,
    );
  }

  test(
    `a batch slot records ${change.reason} during grading and cannot return a stale grade`,
    async () => {
      await using resources = new AsyncDisposableStack();
      const session = await isolated(resources);
      const { daemon } = session;
      const { home } = daemon.place;
      const id = "roster";
      const slotId = "item";
      const { plan, objective } = launch(id, setup(home, "grade", change.id));
      const submitted = daemon.host.programs.batch({
        id,
        plan,
        objective,
        batch: {
          version: 1,
          capacity: 1,
          maxActions: 4,
          slots: [{ id: slotId, subject }],
          completion: { minimumSuccesses: 1 },
        },
      });
      await observed(daemon, id, "waiting", true);
      const first = observation(change.id);
      await daemon.host.programs.observe({ id, slotId, observation: first });
      await applied(home, "grade");
      const newer = {
        ...first,
        sequence: 2,
        reference: "new",
        version: change.version,
        isPositive: change.isPositive,
      };
      const capture = daemon.host.programs.observe({ id, slotId, observation: newer });
      await observed(daemon, id, "invalidated", true);
      await Bun.write(`${home}/resume`, "continue");
      expect(await capture).toMatchObject({
        proofRevision: { state: "invalidated", input: { reason: change.reason } },
      });
      expect(await submitted).toMatchObject({ slots: [{ id: slotId, disposition: "invalid" }] });
      const reopened = await session.restart();
      expect(await reopened.host.programs.replay({ id, slotId })).toMatchObject({
        disposition: "invalidated",
        invalidated: change.reason,
      });
      expect(await applications(home, "grade")).toHaveLength(1);
    },
    LIMIT_MS,
  );
}
