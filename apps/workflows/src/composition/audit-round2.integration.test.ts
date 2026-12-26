import { expect, test } from "bun:test";
import { connectWorkflows } from "@seatd/client/workflow-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { bootPlainDaemon, plainPlace, removePlace } from "../../../feature-daemon/e2e/_plain-daemon.ts";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { fenceDrainedInPlace } from "../adapters/sqlite/drain.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { withDaemon } from "../run/daemon-connection.adapter.ts";
import {
  buildFailingOnExitSpec,
  buildIsolateKeyedSpec,
  buildIsolateOnExpireSpec,
  buildSharedServiceSpec,
  buildStreamSpec,
  ISOLATE_SCRIPT,
} from "./_audit-round2-specs.ts";
import { programHost } from "./program-host.ts";

const POLL_WAIT_MS = 100;
const STREAM_SUBSCRIBE_SETTLE_MS = 150;
const MAX_POLL_ATTEMPTS = 200;
const LAUNCHER = Bun.fileURLToPath(new URL("../../../pipe/src/main.ts", import.meta.url));

async function waitForClosed(wf: ReturnType<typeof connectWorkflows>, id: string): Promise<JsonValue> {
  async function check(attempt: number): Promise<JsonValue> {
    const shown: JsonValue = JSON.parse(JSON.stringify(await wf.show({ id })));
    const isClosed = isJsonObjectValue(shown) && isJsonObjectValue(shown.cut) && shown.cut.phase === "closed";
    const isSettled =
      isJsonObjectValue(shown) && isJsonObjectValue(shown.endpoint) && shown.endpoint.settled === true;
    if (isClosed || isSettled || attempt >= MAX_POLL_ATTEMPTS) {
      return shown;
    }
    await Bun.sleep(POLL_WAIT_MS);
    return await check(attempt + 1);
  }
  return await check(0);
}

async function runAuditRound2Suite(
  wf: ReturnType<typeof connectWorkflows>,
  root: string,
  wsDir: string,
  scriptPath: string,
): Promise<{
  readonly b3: JsonValue;
  readonly b5: JsonValue;
  readonly b11: JsonValue;
  readonly b6: JsonValue;
  readonly b6Error: string;
  readonly svc1: JsonValue;
  readonly svc2: JsonValue;
}> {
  const buildsWs = `${wsDir}/builds-ws`;
  Bun.spawnSync(["mkdir", "-p", buildsWs]);

  const b3Spec = buildStreamSpec(wsDir);
  await wf.run({ id: "b3-1", plan: b3Spec.plan, objective: b3Spec.objective, subject: "s1" });
  await Bun.sleep(STREAM_SUBSCRIBE_SETTLE_MS);
  await withDaemon(root, async (client) => {
    await client.spawn({
      seat: "stream-trigger-seat",
      provider: "/bin/sh",
      argv: ["/bin/sh", "-c", "sleep 0.25; exit 0"],
      workDir: wsDir,
    });
  });
  const b3 = await waitForClosed(wf, "b3-1");

  const b5Spec = buildIsolateOnExpireSpec(wsDir, scriptPath);
  await wf.run({ id: "b5-1", plan: b5Spec.plan, objective: b5Spec.objective, subject: "s1" });
  const b5 = await waitForClosed(wf, "b5-1");

  const b11Spec = buildIsolateKeyedSpec(wsDir, scriptPath);
  await wf.run({ id: "b11-1", plan: b11Spec.plan, objective: b11Spec.objective, subject: "s1" });
  await wf.keyed({ id: "b11-1", scope: "rev", key: "rev-2", event: "rev.push", payload: { rev: "rev-2" } });
  const b11 = await waitForClosed(wf, "b11-1");

  const b6Spec = buildFailingOnExitSpec(wsDir);
  let b6Error = "";
  try {
    await wf.run({ id: "b6-1", plan: b6Spec.plan, objective: b6Spec.objective, subject: "s1" });
  } catch (error) {
    b6Error = String(error);
  }
  const b6 = await waitForClosed(wf, "b6-1");

  const svc = buildSharedServiceSpec(buildsWs, `${wsDir}/builds.jsonl`);
  await Promise.all([
    wf.run({ id: "svc-1", plan: svc.plan, objective: svc.objective, subject: "a" }),
    wf.run({ id: "svc-2", plan: svc.plan, objective: svc.objective, subject: "b" }),
  ]);
  const [svc1, svc2] = await Promise.all([waitForClosed(wf, "svc-1"), waitForClosed(wf, "svc-2")]);
  return { b3, b5, b11, b6, b6Error, svc1, svc2 };
}

test("B3, B5, B6, B11, and concurrent shared-service open all pass through programHost", async () => {
  const place = await plainPlace("private");
  const daemon = await bootPlainDaemon(place, {
    [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
    [SEATD_VARIABLE.allowUncapped.current]: "1",
  });
  using wsDir = replayDirectory();
  const scriptPath = `${wsDir.path}/iso.mjs`;
  await Bun.write(scriptPath, ISOLATE_SCRIPT);
  const hostFailures: unknown[] = [];
  try {
    using store = new WorkflowStore(`${place.root}/workflows.sqlite`);
    fenceDrainedInPlace(store);
    using _host = programHost(store, place.root, {
      failed(error: unknown): void {
        hostFailures.push(error);
      },
    });
    const wf = connectWorkflows(`${place.root}/workflows.sock`, { token: daemon.token });
    const res = await runAuditRound2Suite(wf, place.root, wsDir.path, scriptPath);
    expect(res.b3).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
    expect(res.b5).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
    expect(res.b11).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
    expect(res.b6Error).toContain("did not succeed");
    expect(res.b6).toMatchObject({ endpoint: { settled: true } });
    expect(res.svc1).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
    expect(res.svc2).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
    expect(hostFailures).toHaveLength(0);
  } finally {
    await daemon.close();
    await removePlace(place);
  }
});
