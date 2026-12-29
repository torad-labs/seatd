import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { confinedEndpoint } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY, MANAGED_LAUNCH_SCOPED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { plan, run } from "../composition/_inspection.ts";
import { standIn } from "./_daemon-stand-in.ts";
import { ECHO } from "./_guest.ts";
import { openClusterCapabilities } from "./cluster-runtime.service.ts";
import { ServicePool } from "./service-pool.service.ts";

const advertised: readonly string[] = [
  ...Object.values(MANAGED_CAPABILITY),
  MANAGED_LAUNCH_SCOPED_CAPABILITY,
];
const transform = cap.endpoint("echo", {
  kind: "transform-wasm",
  mode: "partitioned",
  endpoint: confinedEndpoint({ id: "echo", bytes: ECHO, cleanupMs: 500 }),
});
const refusal = "receiver would not start";

function refuseLaunch({ launchKey = "", session = "", seat = "" }: JsonObject): JsonObject {
  const launch = { launchKey, session, seat, scoped: true, declaration: "echo" };
  return {
    ok: true,
    result: { ...launch, cwd: "/tmp", directory: "/tmp", status: "failed", reason: refusal },
  };
}

test("a confined capability launches from the program root, without a folder of its own", async () => {
  using dir = replayDirectory();
  using daemon = standIn(dir.path, advertised, { launch: refuseLaunch });
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const rows = new Endpoints(store);
  const { signal } = new AbortController();
  const context = { root: dir.path, rows, broker: rows.broker, servicePool: new ServicePool(rows), signal };
  const row = {
    run,
    key: "key",
    subject: "sample",
    started: Date.now(),
    plan: { ...plan, objective: { ...plan.objective, timeoutMs: 60_000 }, caps: [transform] },
  };
  await expect(openClusterCapabilities(context, row)).rejects.toThrow(refusal);
  expect(daemon.asked.find(({ op }) => op === "launch")).toMatchObject({ template: { cwd: dir.path } });
});
