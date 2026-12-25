import { expect, test } from "bun:test";
import { FLEET_CAPABILITY } from "@seatd/protocol/fleet";
import { FLEET_CURRENT_CAPABILITY } from "@seatd/protocol/fleet-current";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Environment } from "../cli/cli-environment.types.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { isolated, newRoot, TOKEN } from "./_attach-run-fixtures.ts";
import { startDaemon } from "./_inspect-daemon.ts";

const SNAPSHOT = { cursor: "boot:2", isReset: false, seats: [], tasks: [], events: [] };

async function run(
  root: string,
  options: { readonly words: readonly string[]; readonly env: Environment },
): Promise<{ code: number; replies: readonly unknown[] }> {
  const out: string[] = [];
  const code = await runSeatd({
    argv: ["fleet", ...options.words, "--root", root, "--json"],
    environment: {
      env: options.env,
      cwd: root,
      isStdinTty: false,
      output: { out: (line: string): number => out.push(line), err: (): void => undefined },
      readStdin: () => Promise.resolve(""),
    },
  });
  return { code, replies: out.map((line) => JSON.parse(line)) };
}

test(
  "question and status commands target the selected daemon and the original worker, not the default root",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const worker = {
      seat: "desk",
      id: "seat_1",
      process: "running",
      isPipe: true,
      activity: "waiting",
      observedAt: null,
      isMetered: false,
      tokens: null,
      costUsd: null,
      contextTokens: null,
      questions: 1,
    };
    const daemon = startDaemon(
      { ok: true, result: { ...SNAPSHOT, seats: [worker] } },
      { root, verb: "fleet", capabilities: [FLEET_CAPABILITY] },
    );
    cleanups.push(daemon.stop);
    const out: string[] = [];
    const code = await runSeatd({
      argv: ["fleet", "attention", "--root", root],
      environment: {
        env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
        cwd: root,
        isStdinTty: false,
        output: { out: (line: string): number => out.push(line), err: (): void => undefined },
        readStdin: () => Promise.resolve(""),
      },
    });
    expect(code).toBe(EXIT_CODE.ok);
    expect(out.join("\n")).toContain(`seatd answer seat_1 --answers JSON --root ${root}`);
    expect(out.join("\n")).toContain(`seatd status seat_1 --root ${root}`);
  }),
);

test(
  "a watch prints one complete, unfiltered JSON result with the new cursor",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const daemon = startDaemon(
      { ok: true, result: SNAPSHOT },
      { root, verb: "fleet", capabilities: [FLEET_CAPABILITY] },
    );
    cleanups.push(daemon.stop);
    const result = await run(root, {
      words: ["watch", "boot:1"],
      env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
    });
    expect(result).toEqual({
      code: EXIT_CODE.ok,
      replies: [{ ok: true, command: "fleet", result: SNAPSHOT }],
    });
  }),
);

test(
  "changes respects the manager-only snapshot refusal before opening a local repository",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const daemon = startDaemon(
      { ok: false, error: "PRINCIPAL_DENIED", reason: "manager only" },
      { root, verb: "fleet", capabilities: [FLEET_CAPABILITY] },
    );
    cleanups.push(daemon.stop);
    const result = await run(root, {
      words: ["changes", "--repo", "not-a-repo", "--diff"],
      env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
    });
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(result.replies).toEqual([
      { ok: false, command: "fleet", error: "PRINCIPAL_DENIED", reason: "manager only" },
    ]);
  }),
);

test(
  "a daemon without fleet support cannot accept an assignment",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const daemon = startDaemon({ ok: true, result: SNAPSHOT }, { root, verb: "fleet", capabilities: [] });
    cleanups.push(daemon.stop);
    const result = await run(root, {
      words: ["assign", "build", "worker", "release", "ci"],
      env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
    });
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(result.replies).toMatchObject([{ error: "BACKEND_DENIED" }]);
  }),
);

test(
  "neither attach spelling nor a blank seat credential falls back to local host authority",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    for (const key of ["SEATD_ATTACH_TOKEN", "TORAD_ATTACH_TOKEN", "SEATD_SEAT_TOKEN", "TORAD_SEAT_TOKEN"]) {
      const env = { [key]: " " };
      if (key.includes("ATTACH")) {
        env[key] = TOKEN;
      }
      const result = await run(root, { words: ["attention"], env });
      expect(result.code).toBe(EXIT_CODE.refused);
      expect(result.replies).toMatchObject([{ error: "PRINCIPAL_DENIED" }]);
      expect(JSON.stringify(result.replies)).not.toContain(TOKEN);
    }
  }),
);

const CURRENT = {
  id: "build",
  seatId: "seat_7",
  attempt: 2,
  revision: 3,
  updatedAt: 1_797_000_000_000,
  goal: "parser changes",
  criteria: "parser tests",
  state: "pending",
  pendingCount: 1,
  failedCount: 1,
  budgetExhausted: false,
};
const SEAT_ENV = Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]);

/** The names of a printed envelope's `result`, in the order it printed them. */
function resultKeysOf(reply: unknown): string[] {
  if (typeof reply === "object" && reply !== null && "result" in reply) {
    const { result } = reply;
    if (typeof result === "object" && result !== null) {
      return Object.keys(result);
    }
  }
  return [];
}

test(
  "current sends only version 1 and prints the eleven allowlisted fields, whatever order the daemon used",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const seen: JsonObject[] = [];
    const reversed = Object.fromEntries(Object.entries(CURRENT).reverse());
    const daemon = startDaemon(
      (request: JsonObject) => {
        seen.push(request);
        return { ok: true, result: { version: 1, current: reversed } };
      },
      { root, verb: "fleetCurrent", capabilities: [FLEET_CURRENT_CAPABILITY] },
    );
    cleanups.push(daemon.stop);
    const result = await run(root, { words: ["current"], env: SEAT_ENV });
    expect(result).toEqual({
      code: EXIT_CODE.ok,
      replies: [{ ok: true, command: "fleet", result: CURRENT }],
    });
    expect(resultKeysOf(result.replies[0])).toEqual(Object.keys(CURRENT));
    expect(seen).toMatchObject([{ verb: "fleetCurrent", args: { version: 1 } }]);
    expect(seen.map((request) => request.args)).toEqual([{ version: 1 }]);
  }),
);

test(
  "current needs only its own capability, and a daemon without it is refused before any request is sent",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const seen: JsonObject[] = [];
    const daemon = startDaemon(
      (request: JsonObject) => {
        seen.push(request);
        return { ok: true, result: { version: 1, current: CURRENT } };
      },
      { root, verb: "fleetCurrent", capabilities: [FLEET_CAPABILITY] },
    );
    cleanups.push(daemon.stop);
    const result = await run(root, { words: ["current"], env: SEAT_ENV });
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(result.replies).toMatchObject([{ ok: false, error: "BACKEND_DENIED" }]);
    expect(JSON.stringify(result.replies)).toContain("fleet-current-v1");
    expect(seen).toEqual([]);
  }),
);

test(
  "a reply of another version, with a stray field, or with a state that is not active is never echoed",
  isolated(async (cleanups) => {
    for (const reply of [
      { version: 2, current: CURRENT },
      { version: 1, current: { ...CURRENT, dependsOn: ["private-sibling"] } },
      { version: 1, current: CURRENT, note: "private note" },
      { version: 1, current: { ...CURRENT, state: "verified" } },
      { version: 1, current: { ...CURRENT, revision: 0 } },
      { version: 1, current: { ...CURRENT, failedCount: 2 } },
      { version: 1, current: { ...CURRENT, goal: "two\nlines" } },
      { ...CURRENT },
    ]) {
      const root = await newRoot(cleanups);
      const daemon = startDaemon(
        { ok: true, result: reply },
        { root, verb: "fleetCurrent", capabilities: [FLEET_CURRENT_CAPABILITY] },
      );
      cleanups.push(daemon.stop);
      const result = await run(root, { words: ["current"], env: SEAT_ENV });
      expect(result.code).not.toBe(EXIT_CODE.ok);
      expect(JSON.stringify(result.replies)).not.toContain("private");
      expect(result.replies).toMatchObject([{ ok: false, command: "fleet" }]);
    }
  }),
);

test(
  "a refusal from the daemon is reported as it came, with no result",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const daemon = startDaemon(
      { ok: false, error: "BACKEND_DENIED", reason: "no active fleet assignment for this seat" },
      { root, verb: "fleetCurrent", capabilities: [FLEET_CURRENT_CAPABILITY] },
    );
    cleanups.push(daemon.stop);
    const result = await run(root, { words: ["current"], env: SEAT_ENV });
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(result.replies).toEqual([
      {
        ok: false,
        command: "fleet",
        error: "BACKEND_DENIED",
        reason: "no active fleet assignment for this seat",
      },
    ]);
  }),
);

test(
  "current never reaches for host authority: no seat token, a blank one, or an attach one is refused without a connection",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const seen: JsonObject[] = [];
    const daemon = startDaemon(
      (request: JsonObject) => {
        seen.push(request);
        return { ok: true, result: { version: 1, current: CURRENT } };
      },
      { root, verb: "fleetCurrent", capabilities: [FLEET_CURRENT_CAPABILITY] },
    );
    cleanups.push(daemon.stop);
    for (const env of [
      {},
      Object.fromEntries([["SEATD_SEAT_TOKEN", " "]]),
      Object.fromEntries([["TORAD_SEAT_TOKEN", ""]]),
      Object.fromEntries([["SEATD_ATTACH_TOKEN", TOKEN]]),
      Object.fromEntries([...Object.entries(SEAT_ENV), ["TORAD_ATTACH_TOKEN", TOKEN]]),
    ]) {
      const result = await run(root, { words: ["current"], env });
      expect(result.code).toBe(EXIT_CODE.refused);
      expect(result.replies).toMatchObject([{ ok: false, error: "PRINCIPAL_DENIED" }]);
      expect(JSON.stringify(result.replies)).not.toContain(TOKEN);
    }
    expect(seen).toEqual([]);
  }),
);
