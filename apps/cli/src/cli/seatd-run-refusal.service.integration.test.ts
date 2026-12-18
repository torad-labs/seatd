import { describe, expect, test } from "bun:test";
import type { CliEnvironment } from "./cli-environment.types.ts";
import { EXIT_CODE } from "./exit-codes.policy.ts";
import { runSeatd } from "./seatd-run.service.ts";

/*
 * A refusal says which command was refused and what it acted on, so a person reading a log of several refusals, or
 * a script reading one line of stderr, can tell which of its commands it belongs to. Here the commands act on a
 * message; each is refused because no daemon runs under the root.
 */

/** `seatd <argv>` with no daemon under a root of its own, so each command that needs one is refused unreachable. */
async function refusedWithoutDaemon(
  ...argv: string[]
): Promise<{ readonly code: number; readonly err: readonly string[] }> {
  const err: string[] = [];
  const environment: CliEnvironment = {
    env: Object.fromEntries([["SEATD_ROOT", `/tmp/seatd-refusal-${crypto.randomUUID()}`]]),
    cwd: "/work/here",
    isStdinTty: false,
    output: {
      out: (): void => undefined,
      err: (line: string): void => {
        err.push(line);
      },
    },
    readStdin: () => Promise.resolve(""),
  };
  return { code: await runSeatd({ argv, environment }), err };
}

describe("a refusal of a command that acts on a message", () => {
  test("names the message, as one that acts on a seat names the seat", async () => {
    const onMessage = await refusedWithoutDaemon("delivery-status", "m-17");
    const onSeat = await refusedWithoutDaemon("status", "builder-a");

    expect(onMessage.code).toBe(EXIT_CODE.refused);
    expect(onMessage.err[0]).toContain("seatd delivery-status m-17:");
    expect(onSeat.err[0]).toContain("seatd status builder-a:");
  });
});
