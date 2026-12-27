import { createSeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { readLogOutputResult } from "@seatd/protocol/verb-output-log";
import { sqliteLaunchers } from "#adapters/sqlite/launcher.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { platformHost } from "#composition/platform.ts";
import { createCleanups } from "./_cleanups.ts";
import { refusalOf, unwrap } from "./_harness.ts";
import { DEADLINE, peer, peerSupport } from "./_managed-pipe.ts";
import {
  bootPlainDaemon,
  type PlainDaemon,
  type PlainPlace,
  plainPlace,
  removePlace,
} from "./_plain-daemon.ts";
import { waitUntil } from "./_real-holder.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);

const settings: Readonly<Record<string, string>> = {
  [SEATD_VARIABLE.allowUncapped.current]: "1",
};

const hostFacts: ProcessFacts = platformHost().facts;

function bindScopedChild(
  place: PlainPlace,
  child: { readonly pid: number; readonly start: string; readonly workspace: string },
): void {
  using db = openSeatdDatabase({ path: pathInRoot(place.root, ROOT_FILE.database) });
  sqliteLaunchers(db.database).put({
    seat: "scoped-child",
    lineage: {
      launch: "launch-k2-test",
      realm: { run: "run-k2", id: "realm-child", revision: 1 },
      parent: null,
      child: "child-k2-test",
      boot: null,
    },
    realmPolicy: {
      workspaceDir: child.workspace,
      ownedChildren: ["owned-child"],
      grants: [{ target: "observed-worker", mode: "observe" }],
    },
    tokenDigest: "unused-digest",
    secret: "unused-secret",
    scope: null,
    launcherPid: child.pid,
    launcherStart: child.start,
    launcherVersion: null,
    generation: 1,
    childPid: child.pid,
    childStart: child.start,
  });
}

async function setupSeats(daemon: PlainDaemon, place: PlainPlace, workspace: string): Promise<string> {
  unwrap(
    await daemon.host.spawn({
      seat: "sibling-secret",
      provider: "/bin/sh",
      extraArgs: ["-c", "sleep 30"],
      workDir: place.home,
    }),
  );
  unwrap(
    await daemon.host.spawn({
      seat: "observed-worker",
      provider: "/bin/sh",
      extraArgs: ["-c", "sleep 30"],
      workDir: place.home,
    }),
  );
  unwrap(
    await daemon.host.spawn({
      seat: "owned-child",
      provider: "/bin/sh",
      extraArgs: ["-c", "sleep 30"],
      workDir: workspace,
    }),
  );
  const sent = unwrap(await daemon.host.sendMessage({ seat: "observed-worker", text: "from-host" }));
  return sent.messageId;
}

function listedSeatNames(listed: JsonValue | undefined): string[] {
  if (!isJsonObjectValue(listed)) {
    return [];
  }
  const { result } = listed;
  if (!isJsonObjectValue(result)) {
    return [];
  }
  if (!Array.isArray(result.seats)) {
    return [];
  }
  const names: string[] = [];
  for (const row of result.seats) {
    if (isJsonObjectValue(row) && typeof row.seat === "string") {
      names.push(row.seat);
    }
  }
  return names;
}

function assertProbeResults(raw: JsonValue): void {
  if (!isJsonObjectValue(raw)) {
    throw new Error("probe output was not an object");
  }
  expect(raw.listed).toMatchObject({ ok: true });
  const listedNames = listedSeatNames(raw.listed);
  expect(listedNames).toContain("owned-child");
  expect(listedNames).toContain("observed-worker");
  expect(listedNames).not.toContain("sibling-secret");

  expect(raw.subAck).toMatchObject({ ok: true });
  const eventsText = JSON.stringify(raw.seenEvents);
  expect(eventsText).toContain("observed-worker");
  expect(eventsText).not.toContain("sibling-secret");

  expect(raw.observeRead).toMatchObject({ ok: true });
  expect(raw.observeKill).toMatchObject({
    ok: false,
    error: "PRINCIPAL_DENIED",
    realmRefusal: { heldRealm: "run-k2:realm-child", requiredMode: "exclusive", target: "observed-worker" },
  });
  expect(raw.siblingRead).toMatchObject({
    ok: false,
    error: "PRINCIPAL_DENIED",
    realmRefusal: { heldRealm: "run-k2:realm-child", requiredMode: "observe", target: "sibling-secret" },
  });
  expect(raw.siblingSend).toMatchObject({
    ok: false,
    error: "PRINCIPAL_DENIED",
    realmRefusal: {
      heldRealm: "run-k2:realm-child",
      requiredMode: "shared-service",
      target: "sibling-secret",
    },
  });
  assertLogAccess(raw);
  assertHostRefusals(raw);
}

function assertLogAccess(raw: JsonObject): void {
  expect(raw.logOutside).toMatchObject({
    ok: false,
    error: "PRINCIPAL_DENIED",
    realmRefusal: {
      heldRealm: "run-k2:realm-child",
      target: expect.stringContaining("/tmp/k2-escape.log"),
    },
  });
  expect(raw.logTraversal).toMatchObject({
    ok: false,
    error: "PRINCIPAL_DENIED",
    realmRefusal: { heldRealm: "run-k2:realm-child" },
  });
  expect(raw.logSymlinkEscape).toMatchObject({
    ok: false,
    error: "PRINCIPAL_DENIED",
    realmRefusal: { heldRealm: "run-k2:realm-child" },
  });
  expect(raw.logInside).toMatchObject({ ok: true });
}

function assertHostRefusals(raw: JsonObject): void {
  expect(raw.untargetedBuilds).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  expect(raw.untargetedProcesses).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  expect(raw.isolationStatus).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  expect(raw.attemptLeases).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  expect(raw.taskSignals).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  expect(raw.fleetVerify).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  expect(raw.withdrawHostMsg).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
}

async function runScopedProbe(
  daemon: PlainDaemon,
  place: PlainPlace,
  options: { readonly workspace: string; readonly hostMessageId: string },
): Promise<JsonValue> {
  const probeScript = Bun.fileURLToPath(new URL("./_k2-realm-probe.ts", import.meta.url));
  const marker = `${place.home}/k2-probe-result.json`;
  const gate = `${place.home}/k2-gate`;
  const child = Bun.spawn(
    [
      "/bin/sh",
      "-c",
      `while [ ! -f "$1" ]; do sleep 0.02; done; shift; exec "$@"`,
      "sh",
      gate,
      process.execPath,
      probeScript,
      place.root,
      options.workspace,
      marker,
      "sibling-secret",
      "observed-worker",
      "owned-child",
      options.hostMessageId,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  cleanups.add(() => {
    if (child.exitCode === null) {
      child.kill();
    }
  });
  const life = hostFacts.identity(child.pid);
  if (life.kind !== "known") {
    throw new Error("could not inspect scoped probe process identity");
  }
  bindScopedChild(place, { pid: child.pid, start: life.value.start, workspace: options.workspace });
  await Bun.write(gate, "go");
  await waitUntil(() => Bun.file(`${marker}.subscribed`).exists(), "realm subscription");
  unwrap(await daemon.host.write({ seat: "sibling-secret", bytes: "secret-event\n" }));
  unwrap(await daemon.host.write({ seat: "observed-worker", bytes: "visible-event\n" }));
  const exitCode = await child.exited;
  if (exitCode !== 0) {
    const stderr = await new Response(child.stderr).text();
    throw new Error(`k2 probe exited ${exitCode}: ${stderr}`);
  }
  return await Bun.file(marker).json();
}

const support = peerSupport();

if (support === "live") {
  test(
    "a scoped child replaying host.token is attenuated while Root Realm stays unaffected",
    async () => {
      const place = await plainPlace("private");
      cleanups.add(() => removePlace(place));
      const workspace = `${place.home}/realm-workspace`;
      await Bun.write(`${workspace}/.keep`, "");
      await Bun.spawn(["ln", "-s", place.home, `${workspace}/escape-link`]).exited;
      const daemon = await bootPlainDaemon(place, settings);
      cleanups.add(() => daemon.close());
      const hostMessageId = await setupSeats(daemon, place, workspace);

      assertProbeResults(await runScopedProbe(daemon, place, { workspace, hostMessageId }));

      const ownerList = unwrap(await daemon.host.list());
      expect(ownerList.seats.map((row) => row.seat)).toContain("sibling-secret");
      const ownerLog = unwrap(
        await daemon.host.call("logOutput", {
          args: { seat: "sibling-secret", path: `${place.home}/owner-outside.log` },
          read: readLogOutputResult,
        }),
      );
      expect(ownerLog.outputLog).toBe(`${place.home}/owner-outside.log`);
    },
    DEADLINE,
  );
} else {
  test(
    `${support} peer identification refuses an unresolved connector while a scoped receiver is live`,
    async () => {
      const place = await plainPlace("private");
      cleanups.add(() => removePlace(place));
      const daemon = await bootPlainDaemon(place, settings);
      cleanups.add(() => daemon.close());
      bindScopedChild(place, { ...peer(process.pid), workspace: place.home });
      const connection = await createSeatdClient({ socketPath: daemon.socketPath, token: daemon.token });
      expect(refusalOf(connection).error).toBe("PRINCIPAL_DENIED");
    },
    DEADLINE,
  );
}
