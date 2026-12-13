import { expect, test } from "bun:test";
import { FLEET_CAPABILITY } from "@seatd/protocol/fleet";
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
