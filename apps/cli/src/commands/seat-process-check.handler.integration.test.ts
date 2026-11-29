import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { startDaemon } from "./_inspect-daemon.ts";

const TOKEN_LENGTH = 64;
const UNKNOWN_SEAT_EXIT = 3;
const SEAT = "bridge-a";
const PID = 4242;
const PROC_START = "123456";
const TOKEN = "a".repeat(TOKEN_LENGTH);
const TOKEN_ENV: Readonly<Record<string, string>> = Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]);

function tempRoot(): string {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-process-check.XXXXXX"]);
  if (made.exitCode !== 0) {
    throw new Error(made.stderr.toString());
  }
  return made.stdout.toString().trim();
}

function removeRoot(root: string): void {
  const removed = Bun.spawnSync(["rm", "-rf", "--", root]);
  if (removed.exitCode !== 0) {
    throw new Error(removed.stderr.toString());
  }
}

async function run(
  argv: readonly string[],
  response: JsonValue,
): Promise<{ readonly code: number; readonly out: string[]; readonly err: string[] }> {
  const root = tempRoot();
  const daemon = startDaemon(response, {
    verb: "seatProcessCheck",
    root,
    capabilities: ["seat-process-check"],
  });
  const out: string[] = [];
  const err: string[] = [];
  try {
    const code = await runSeatd({
      argv: [...argv, "--root", root],
      environment: {
        env: TOKEN_ENV,
        cwd: "/",
        isStdinTty: false,
        output: {
          out: (line: string): void => {
            out.push(line);
          },
          err: (line: string): void => {
            err.push(line);
          },
        },
        readStdin: async () => "",
      },
    });
    return { code, out, err };
  } finally {
    daemon.stop();
    removeRoot(root);
  }
}

test("seatProcessCheck prints observational owned and not-owned verdicts as successful JSON queries", async () => {
  const owned = {
    seat: SEAT,
    pid: PID,
    procStart: PROC_START,
    state: "owned",
    isForeground: true,
  };
  const notOwned = { ...owned, state: "not-owned", isForeground: false };
  for (const reply of [owned, notOwned]) {
    const result = await run(["seatProcessCheck", SEAT, String(PID), PROC_START, "--json"], {
      ok: true,
      result: reply,
    });
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(result.out.map((line) => JSON.parse(line))).toEqual([
      { ok: true, command: "seatProcessCheck", result: reply },
    ]);
  }
});

test("seatProcessCheck refuses malformed PID and start identity with exit 2", async () => {
  const reply = {
    seat: SEAT,
    pid: PID,
    procStart: PROC_START,
    state: "unknown",
    isForeground: null,
  };
  for (const argv of [
    ["seatProcessCheck", SEAT, "0", PROC_START, "--json"],
    ["seatProcessCheck", SEAT, String(PID), "0", "--json"],
    ["seatProcessCheck", SEAT, String(PID), "000123", "--json"],
  ]) {
    const result = await run(argv, { ok: true, result: reply });
    expect(result.code).toBe(2);
    expect(result.out.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ ok: false, command: "seatProcessCheck", error: "USAGE" }),
    ]);
  }
});

test("seatProcessCheck keeps an unknown seat as the existing protocol error", async () => {
  const result = await run(["seatProcessCheck", SEAT, String(PID), PROC_START, "--json"], {
    ok: false,
    error: "UNKNOWN_SEAT",
    reason: "unknown seat bridge-a",
  });
  expect(result.code).toBe(UNKNOWN_SEAT_EXIT);
  expect(result.out.map((line) => JSON.parse(line))).toEqual([
    expect.objectContaining({ ok: false, command: "seatProcessCheck", error: "UNKNOWN_SEAT" }),
  ]);
});
