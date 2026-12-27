import { createSeatdClient, managed } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { readFleetReply } from "@seatd/protocol/fleet";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  MANAGED_UNKNOWN_BUNDLE,
  MANAGED_UNKNOWN_LAUNCH,
  type ManagedRequest,
} from "@seatd/protocol/managed-pipes";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { createCleanups } from "./_cleanups.ts";
import { refusalOf, unwrap } from "./_harness.ts";
import { DEADLINE, launchKey, ready, settle } from "./_managed-pipe.ts";
import { bootPlainDaemon, type PlainDaemon, plainPlace, removePlace } from "./_plain-daemon.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const BUNDLE = { op: "reserve", bundle: "run-a", ids: ["producer", "review"] } as const;
test("capacity is reserved against ordinary callers, never partially or twice", async () => {
  const daemon = await cleanups.startDaemon({ roles: ["gym"] });
  const { host } = daemon;
  const full = Array.from({ length: 64 }, (_entry, index) => `slot-${index}`);
  const take = { ...BUNDLE, ids: full };
  expect(unwrap(await managed(host, take))).toEqual(unwrap(await managed(host, take)));
  const role = await daemon.connect(await daemon.root.readRoleToken("gym"));
  cleanups.add(() => role.close());
  expect((await managed(role, { op: "release", bundle: take.bundle })).ok).toBe(false);
  const { token, episode } = unwrap(await host.spawn({ seat: "shell", provider: "sh" }));
  if (episode === undefined) {
    throw new Error("missing test worker episode");
  }
  expect(unwrap(await managed(host, { op: "identifyEpisode", token })).episode).toBe(episode);
  const assign = { action: "assign", id: "outside", seat: "shell", goal: "work", criteria: "proof" };
  expect((await host.call("fleet", { args: assign, read: readFleetReply })).ok).toBe(false);
  expect((await managed(host, { ...BUNDLE, bundle: "other" })).ok).toBe(false);
  expect((await managed(host, BUNDLE)).ok).toBe(false);
  const release = { op: "release", bundle: take.bundle } as const;
  expect(unwrap(await managed(host, release)).released).toBe(true);
  unwrap(await host.call("fleet", { args: assign, read: readFleetReply }));
  expect(unwrap(await managed(host, { ...BUNDLE, bundle: "other" })).ids).toEqual(BUNDLE.ids);
  expect((await host.call("fleet", { args: { action: "snapshot" }, read: readFleetReply })).ok).toBe(true);
});

test("historical results cannot cross a retry, another seat or an existing result", async () => {
  const { host } = await cleanups.startDaemon();
  const first = unwrap(await host.spawn({ seat: "worker", provider: "sh" }));
  const second = unwrap(await host.spawn({ seat: "next", provider: "sh" }));
  if (first.episode === undefined || second.episode === undefined) {
    throw new Error("missing worker episode");
  }
  const id = "evidence";
  const fleet = (args: JsonObject): ReturnType<typeof host.call> =>
    host.call("fleet", { args, read: readFleetReply });
  unwrap(await fleet({ action: "assign", id, seat: "worker", goal: "work", criteria: "proof" }));
  const report = { op: "report", episode: first.episode, id, attempt: 1, artifact: "result" } as const;
  expect((await managed(host, { ...report, episode: second.episode })).ok).toBe(false);
  unwrap(await fleet({ action: "cancel", id, attempt: 1 }));
  unwrap(await fleet({ action: "retry", id, attempt: 1, seat: "next" }));
  expect((await managed(host, report)).ok).toBe(false);
  expect((await managed(host, { ...report, attempt: 2 })).ok).toBe(false);
  const accepted = { ...report, attempt: 2, episode: second.episode };
  expect(unwrap(await managed(host, accepted)).task.artifact).toBe("result");
  expect((await managed(host, { ...accepted, artifact: "other" })).ok).toBe(false);
});

test("only the host receives a benign absence for a genuinely unknown launch", async () => {
  const daemon = await cleanups.startDaemon({ roles: ["gym"] });
  const role = await daemon.connect(await daemon.root.readRoleToken("gym"));
  cleanups.add(() => role.close());
  const inspect = { op: "inspect", launchKey } as const;
  expect(refusalOf(await managed(daemon.host, inspect))).toEqual({
    error: "BACKEND_DENIED",
    reason: MANAGED_UNKNOWN_LAUNCH,
  });
  const missing = refusalOf(await managed(role, inspect));
  expect(missing.error).toBe("PRINCIPAL_DENIED");
  const template = {
    id: "missing",
    cwd: `${daemon.home.dir}/missing`,
    workspace: "shared",
    argv: ["sh"],
    adapter: "raw",
  } as const;
  const owned = unwrap(
    await managed(role, { op: "launch", launchKey, seat: "owner", session: "owner", template }),
  );
  expect(owned.status).toBe("failed");
  expect(refusalOf(await managed(daemon.host, inspect))).toEqual(missing);
  expect(unwrap(await managed(role, inspect))).toEqual(owned);
});

test(
  "release before reserve survives a restart without taking another principal's slots",
  async () => {
    const place = await plainPlace("private");
    cleanups.add(() => removePlace(place));
    const settings: Readonly<Record<string, string>> = {
      [SEATD_VARIABLE.allowUncapped.current]: "1",
      [SEATD_VARIABLE.roles.current]: "gym",
    };
    const first = await bootPlainDaemon(place, settings);
    cleanups.add(() => first.close());
    const release = { op: "release", bundle: BUNDLE.bundle } as const;
    const missing = { error: "BACKEND_DENIED", reason: MANAGED_UNKNOWN_BUNDLE };
    expect(refusalOf(await managed(first.host, release))).toEqual(missing);
    await first.kill();
    const second = await bootPlainDaemon(place, settings);
    cleanups.add(() => second.close());
    expect(refusalOf(await managed(second.host, release))).toEqual(missing);
    expect(unwrap(await managed(second.host, BUNDLE)).released).toBe(true);
    const role = unwrap(
      await createSeatdClient({
        socketPath: second.socketPath,
        token: (await Bun.file(`${place.root}/gym.token`).text()).trim(),
      }),
    );
    cleanups.add(() => role.close());
    expect(unwrap(await managed(role, BUNDLE)).released).toBe(false);
    expect(refusalOf(await managed(second.host, release)).error).toBe("PRINCIPAL_DENIED");
    expect(unwrap(await managed(role, release)).released).toBe(true);
    expect(unwrap(await managed(role, BUNDLE)).released).toBe(true);
    const ids = Array.from({ length: 64 }, (_entry, index) => `full-${index}`);
    expect(unwrap(await managed(second.host, { op: "reserve", bundle: "all", ids })).released).toBe(false);
  },
  DEADLINE,
);

async function loseAssignmentReply(
  first: PlainDaemon,
  episode: string,
): Promise<Extract<ManagedRequest, { op: "assign" }>> {
  const assign = {
    op: "assign",
    bundle: BUNDLE.bundle,
    launchKey,
    episode,
    id: "producer",
    goal: "reply",
    criteria: "proof",
  } as const;
  const client = unwrap(await createSeatdClient({ socketPath: first.socketPath, token: first.token }));
  cleanups.add(() => client.close());
  client.pauseReads();
  const pending = managed(client, assign);
  const deadline = Date.now() + DEADLINE;
  while ((await ready(first.host)).assignment === undefined) {
    if (Date.now() > deadline) {
      throw new Error("assignment never committed");
    }
    await Bun.sleep(1);
  }
  client.close();
  expect((await pending).ok).toBe(false);
  return assign;
}

test(
  "a lost assignment reply remains cancellable after adoption, without reopening released capacity",
  async () => {
    const place = await plainPlace("private");
    cleanups.add(() => removePlace(place));
    const launcher = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
    const settings: Readonly<Record<string, string>> = {
      [SEATD_VARIABLE.managedLauncher.current]: launcher,
      [SEATD_VARIABLE.allowUncapped.current]: "1",
    };
    const first = await bootPlainDaemon(place, settings);
    cleanups.add(() => first.close());
    const template = {
      id: "cat",
      workspace: "shared",
      cwd: place.home,
      argv: ["/bin/cat"],
      adapter: "raw",
    } as const;
    unwrap(await managed(first.host, BUNDLE));
    unwrap(
      await managed(first.host, {
        op: "launch",
        launchKey,
        seat: "writer",
        session: "run-a:writer",
        template,
      }),
    );
    const row = await ready(first.host);
    expect(row.assignment).toBeUndefined();
    const assign = await loseAssignmentReply(first, row.episode);
    await first.kill();
    const second = await bootPlainDaemon(place, settings);
    cleanups.add(() => second.close());
    const { host } = second;
    const { assignment, episode } = await ready(host);
    if (assignment === undefined) {
      throw new Error("lost assignment after adoption");
    }
    expect(assignment).toEqual({ id: assign.id, attempt: 1 });
    expect(episode).not.toBe(row.episode);
    unwrap(await managed(host, { op: "release", bundle: BUNDLE.bundle }));
    expect(unwrap(await managed(host, BUNDLE)).released).toBe(true);
    expect((await managed(host, { ...assign, episode })).ok).toBe(false);
    expect((await managed(host, { ...assign, episode, id: "review" })).ok).toBe(false);
    const work = { ...assignment, episode };
    expect(unwrap(await managed(host, { op: "cancel", ...work })).task.state).toBe("cancelled");
    unwrap(await managed(host, { op: "archive", ...work }));
    await settle(host, episode);
    const inspected = unwrap(await managed(host, { op: "inspect", launchKey }));
    expect(inspected.assignment).toEqual(assignment);
    expect(inspected.status).toBe("settled");
    expect(unwrap(await managed(host, { op: "archive", ...work })).task.state).toBe("cancelled");
  },
  DEADLINE,
);
