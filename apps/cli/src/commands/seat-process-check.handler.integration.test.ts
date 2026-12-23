import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { startDaemon } from "./_inspect-daemon.ts";

const TOKEN_LENGTH = 64;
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
  try {
    return await invoke(argv, root);
  } finally {
    daemon.stop();
    removeRoot(root);
  }
}

async function invoke(
  argv: readonly string[],
  root: string,
): Promise<{ readonly code: number; readonly out: string[]; readonly err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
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

test("bad PID precedes bad start identity, and both give usage errors before a daemon is needed", async () => {
  const invalidPid = "pid must be a positive safe integer";
  const invalidStart = "procStart must be a bounded positive decimal string";
  const root = `/tmp/seatd-process-check-absent-${crypto.randomUUID()}`;
  for (const [pid, started, reason] of [
    ["0", PROC_START, invalidPid],
    ["0", "0", invalidPid],
    [String(PID), "0", invalidStart],
    [String(PID), "000123", invalidStart],
  ] as const) {
    const result = await invoke(["seatProcessCheck", SEAT, pid, started, "--json"], root);
    expect(result.code).toBe(2);
    expect(result.err[0]).toBe(`seatd: ${reason}`);
    expect(result.out.map((line) => JSON.parse(line))).toEqual([
      { ok: false, command: "seatProcessCheck", error: "USAGE", reason, suggestion: null },
    ]);
  }
});
