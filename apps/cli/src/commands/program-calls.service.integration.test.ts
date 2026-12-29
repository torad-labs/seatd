import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { DISCONNECT, roster, SEAT, startProgramDaemon } from "./_program-daemon.ts";

/*
 * `seatd list` and `seatd stop` where the daemon's program channel refuses or goes away: the seats are still listed,
 * and a stop is tried again or answers as any other stop does.
 */

const RUN = "run-1";
const REFUSED: JsonValue = { ok: false, message: "Programs unavailable" };

interface Ran {
  readonly code: number;
  readonly out: readonly string[];
  readonly err: readonly string[];
  readonly actions: readonly string[];
}

async function seatd(argv: readonly string[], answers: JsonValue[]): Promise<Ran> {
  const daemon = await startProgramDaemon(answers);
  const out: string[] = [];
  const err: string[] = [];
  try {
    const code = await runSeatd({
      argv: [...argv, "--root", daemon.root],
      environment: {
        env: {},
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
    return { code, out, err, actions: daemon.actions };
  } finally {
    daemon.end();
  }
}

/** `seatd --json stop NAME`: its exit code, its one envelope and the program actions it asked for. */
async function stop(
  answers: JsonValue[],
): Promise<{ readonly code: number; readonly reply: unknown; readonly actions: readonly string[] }> {
  const { code, out, actions } = await seatd(["--json", "stop", RUN], answers);
  expect(out).toHaveLength(1);
  return { code, reply: JSON.parse(out[0] ?? ""), actions };
}

describe("stop on a name no seat has", () => {
  test("a daemon lost while the programs were read is asked again, and the run is cancelled", async () => {
    const stopped = await stop([DISCONNECT, roster(RUN), { ok: true, reply: null }]);
    expect(stopped.actions).toEqual(["list", "list", "cancel"]);
    expect(stopped.code).toBe(EXIT_CODE.ok);
    expect(stopped.reply).toMatchObject({ ok: true, result: { killed: true } });
    expect(stopped.reply).not.toHaveProperty("result.confirmed");
  });

  test("a cancel whose answer was lost, on a run gone at the next try, is stopped but not confirmed", async () => {
    const stopped = await stop([roster(RUN), DISCONNECT, roster()]);
    expect(stopped.code).toBe(EXIT_CODE.ok);
    expect(stopped.reply).toMatchObject({ ok: true, result: { killed: true, confirmed: false } });
  });

  test("a name that is no program either is unknown, though the programs could not be read at first", async () => {
    const stopped = await stop([DISCONNECT, roster()]);
    expect(stopped.code).toBe(EXIT_CODE.unknown);
    expect(stopped.reply).toMatchObject({ ok: false, error: "UNKNOWN_SEAT" });
  });

  test("programs the daemon refuses to list are the reason the stop gives", async () => {
    const stopped = await stop([REFUSED]);
    expect(stopped.code).toBe(EXIT_CODE.refused);
    expect(stopped.reply).toMatchObject({
      ok: false,
      error: "BACKEND_DENIED",
      reason: expect.stringContaining("Programs unavailable"),
    });
  });
});

test("list shows the seats, and why the programs are missing, when the daemon refuses to list them", async () => {
  const shown = await seatd(["list"], [REFUSED]);
  expect(shown.code).toBe(EXIT_CODE.ok);
  expect(shown.out.join("\n")).toContain(SEAT);
  expect(shown.err).toEqual([expect.stringContaining("Programs unavailable")]);

  const json = await seatd(["--json", "list"], [REFUSED]);
  expect(json.code).toBe(EXIT_CODE.ok);
  expect(JSON.parse(json.out[0] ?? "")).toMatchObject({
    ok: true,
    result: { seats: [{ seat: SEAT }], programsUnavailable: "Programs unavailable" },
  });
});
