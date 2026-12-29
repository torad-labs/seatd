import { expect, test } from "bun:test";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { TOKEN } from "./_attach-run-fixtures.ts";
import { sink } from "./_messaging-run-fixtures.ts";
import { runCli } from "./_pipe-control-cli.ts";

const SEAT = "bridge-a";
const PID = 4242;
const PROC_START = "123456";

/** The command with no daemon in `root`. */
async function invoke(
  argv: readonly string[],
  root: string,
): Promise<{ readonly code: number; readonly out: string[]; readonly err: string[] }> {
  const { out, err, output } = sink();
  const code = await runSeatd({
    argv: [...argv, "--root", root],
    environment: {
      env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
      cwd: "/",
      isStdinTty: false,
      output,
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
    const result = await runCli(["seatProcessCheck", SEAT, String(PID), PROC_START, "--json"], {
      reply: { ok: true, result: reply },
      verb: "seatProcessCheck",
      capabilities: ["seat-process-check"],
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
