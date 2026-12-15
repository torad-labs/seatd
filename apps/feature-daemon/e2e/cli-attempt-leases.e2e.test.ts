import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { ATTEMPT_EVENT_MAX_BYTES, validateAttemptEvidenceStream } from "@seatd/protocol/attempt-evidence";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { NO_EPISODE_EXTENSIONS } from "#features/seats/episode-extensions.port.ts";
import { binding, cleanups, ENVIRONMENT, EPISODE, OTHER, RUN, SEAT } from "./_attempt-leases.ts";
import { jsonOf, seatdAt } from "./_cli.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";
import { objectOf } from "./_json-reading.ts";

const REFUSED = 4;
afterEach(cleanups.runAll);

function lines(jsonl: string): JsonObject[] {
  const records = jsonl.trimEnd().split("\n");
  const encoder = new TextEncoder();
  for (const line of records) {
    expect(encoder.encode(line).length + 1).toBeLessThanOrEqual(ATTEMPT_EVENT_MAX_BYTES);
  }
  return records.map(objectOf);
}

test("the synthetic example is a sealed, bounded clean lifecycle", async () => {
  const file = Bun.file(new URL("../../../docs/examples/attempt-leases.synthetic.jsonl", import.meta.url));
  const records = lines(await file.text());
  expect(validateAttemptEvidenceStream(records)).toBe(true);
  expect(records.map((row) => row.kind)).toEqual(["reserved", "renewed", "ended", "reset", "terminal"]);
});

async function cli(daemon: BootedDaemon, ...argv: string[]): Promise<JsonObject> {
  const run = await seatdAt(daemon.home.rootDir, ["attempt-leases", ...argv, "--json"]);
  expect(run.exitCode).toBe(0);
  expect(jsonOf(run)).toMatchObject({ command: "attemptLeases", ok: true });
  const { result } = objectOf(run.stdout);
  return objectOf(JSON.stringify(result));
}

async function reserve(daemon: BootedDaemon, episode: string): Promise<string[]> {
  const reply = await cli(
    daemon,
    "reserve",
    "--seat",
    SEAT,
    "--run-id",
    RUN,
    "--episode-id",
    episode,
    "--environment-id",
    ENVIRONMENT,
    "--ttl-ms",
    "60000",
  );
  const { generation, fence, leaseId } = binding(reply);
  return [
    "--environment-id",
    ENVIRONMENT,
    "--lease-id",
    leaseId,
    "--generation",
    generation,
    "--fence",
    String(fence),
  ];
}

test("the CLI emits only evidence lines, with identical JSON results and no post-seal events", async () => {
  const daemon = await cleanups.startDaemon();
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  const first = await reserve(daemon, EPISODE);
  await cli(daemon, "renew", ...first, "--request-id", OTHER, "--ttl-ms", "60000");
  await cli(daemon, "release", ...first);
  await cli(daemon, "reset", ...first);
  expect(await cli(daemon, "inspect")).toMatchObject({ environments: [{ state: "available", fence: 1 }] });
  const args = ["events", "--episode-id", EPISODE];
  const run = await seatdAt(daemon.home.rootDir, ["attemptLeases", ...args, "--jsonl"]);
  expect(run.exitCode).toBe(0);
  const records = lines(run.stdout);
  expect(validateAttemptEvidenceStream(records)).toBe(true);
  expect(records.map((row) => row.kind)).toEqual(["reserved", "renewed", "ended", "reset", "terminal"]);
  expect(records.at(-1)?.coverage).toBe("complete");
  expect((await cli(daemon, ...args)).events).toEqual(records);
  const next = await reserve(daemon, OTHER);
  await cli(daemon, "revoke", ...next);
  await cli(daemon, "close", "--episode-id", OTHER);
  await cli(daemon, "withdraw", "--episode-id", OTHER);
  expect(await cli(daemon, "events", "--episode-id", OTHER)).toMatchObject({ status: "revoked", events: [] });
});

test("absent capability, blank credentials, seat and attach aliases never fall back to the host", async () => {
  const plain = await cleanups.startDaemon({ extensions: { verbs: [], episodes: NO_EPISODE_EXTENSIONS } });
  const args = ["attempt-leases", "inspect", "--json"];
  const missing = await seatdAt(plain.home.rootDir, args);
  expect(missing.exitCode).toBe(REFUSED);
  expect(jsonOf(missing)).toMatchObject({ error: "BACKEND_DENIED" });
  const daemon = await cleanups.startDaemon();
  for (const variable of [
    "SEATD_SEAT_TOKEN",
    "TORAD_SEAT_TOKEN",
    "SEATD_ATTACH_TOKEN",
    "TORAD_ATTACH_TOKEN",
  ]) {
    for (const value of ["", "synthetic"]) {
      const denied = await seatdAt(daemon.home.rootDir, args, { env: [[variable, value]] });
      expect(jsonOf(denied)).toMatchObject({ error: "PRINCIPAL_DENIED" });
      expect(denied.exitCode).toBe(REFUSED);
    }
  }
  const remote = await seatdAt(daemon.home.rootDir, ["--remote", "invalid", ...args]);
  expect(remote.exitCode).toBe(2);
  expect(jsonOf(remote)).toMatchObject({ error: "USAGE" });
});
