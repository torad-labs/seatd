import { expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { SpawnedLoopStore } from "../src/adapters/sqlite/spawned-loops.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { replay } from "../src/run/reactions.policy.ts";
import { setupOrganismE2eFixtures } from "./_gym-organism-peers.ts";
import { cli, isolated, LIMIT_MS, waitSettledEndpoint } from "./_program-session.ts";

const MIN_EXPECTED_GATE_CALLS = 4;

function parseEventLines(rawLog: string): readonly JsonObject[] {
  const parsed: JsonObject[] = [];
  for (const line of rawLog.trim().split("\n")) {
    if (line.length > 0) {
      const entry: JsonValue = JSON.parse(line);
      if (isJsonObjectValue(entry)) {
        parsed.push(entry);
      }
    }
  }
  return parsed;
}

test(
  "seatd run compiles and drives a @seatd/gym organism with declarative retry, confined .ts child/grandchild proposals, sealed exam graduation, and loop pruning",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home, root } = daemon.place;
    const fixtures = await setupOrganismE2eFixtures(home);

    const examplePath = Bun.fileURLToPath(
      new URL("../../../examples/programs/gym-organism.ts", import.meta.url),
    );
    const builtExample = await cli(daemon.place, "build", examplePath);
    expect(builtExample).toMatchObject({ name: "hearing-rsi-organism", version: 2 });

    const cliReply = await cli(
      daemon.place,
      "run",
      fixtures.programTsPath,
      "week-1",
      "--id",
      "org-live",
      "--timeout",
      "45s",
    );
    expect(cliReply).toMatchObject({ id: "org-live" });

    const settled = await waitSettledEndpoint(daemon, "org-live");
    expect({
      disposition: settled.cut.disposition,
      refusalCount: settled.cut.values?.refusalCount,
      lastRefusal: settled.cut.values?.lastRefusal,
    }).toEqual({
      disposition: "graduated",
      refusalCount: 1,
      lastRefusal: expect.any(String),
    });
    expect(settled.cut.values?.graduatedPlaybook).toEqual(["turn-commit-branch"]);
    expect(settled.cut.values?.activeLoopId).toBe("");
    expect(replay(settled.history)).toEqual(settled.cut);

    const events = parseEventLines(await Bun.file(fixtures.stateLogPath).text());
    const gateCalls = events.filter((ev) => ev.worker === "gate");
    expect(gateCalls.length).toBeGreaterThanOrEqual(MIN_EXPECTED_GATE_CALLS);
    expect(gateCalls[0]).toMatchObject({ checkCalls: 1, era: 1, isExamHidden: true });
    expect(gateCalls[1]).toMatchObject({ checkCalls: 2, era: 1 });

    const drillFocuses = events.filter((ev) => ev.worker === "drill").map((ev) => ev.focus);
    expect(drillFocuses).toContain("grandchild-ts");
    expect(drillFocuses).toContain("child-ts");

    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const loops = new SpawnedLoopStore(store);
    expect(loops.openLoops()).toEqual([]);
  },
  LIMIT_MS,
);
