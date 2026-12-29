import { describe, expect, test } from "bun:test";
import type { CliEnvironment } from "./cli-environment.types.ts";
import { COMMAND_SPECS, isCommandName } from "./command-spec.policy.ts";
import { EXIT_CODE } from "./exit-codes.policy.ts";
import { exitCodesOf } from "./help-exit-codes.policy.ts";
import { runSeatd } from "./seatd-run.service.ts";

const CWD = "/work/here";

function codesOnPage(command: Parameters<typeof exitCodesOf>[0]): readonly number[] {
  return exitCodesOf(command).map((entry) => entry.code);
}

/** `seatd <argv>` with no daemon under the root, so a command that needs one ends unreachable. */
async function runWithoutDaemon(...argv: string[]): Promise<number> {
  const environment: CliEnvironment = {
    env: Object.fromEntries([["SEATD_ROOT", `/tmp/seatd-help-exit-${crypto.randomUUID()}`]]),
    cwd: CWD,
    isStdinTty: true,
    output: { out: (): void => undefined, err: (): void => undefined },
    readStdin: () => Promise.resolve(""),
  };
  return await runSeatd({ argv, environment });
}

describe("a page's exit codes are the ones its handler ends with", () => {
  test("version answers 0 with no daemon; doctor and the rest end 4 there, as their pages say", async () => {
    expect(codesOnPage("version")).toEqual([EXIT_CODE.ok, EXIT_CODE.usage]);
    expect(codesOnPage("doctor")).toContain(EXIT_CODE.refused);
    for (const [command, ...operands] of [["whoami"], ["status", "demo"], ["wait", "demo"]] as const) {
      const code = await runWithoutDaemon(command, ...operands);
      expect({ command, code }).toEqual({ command, code: EXIT_CODE.refused });
      expect(codesOnPage(command)).toContain(code);
    }
  });

  test("only the commands that wait for an outcome list 5, and only seat-addressed ones list 3", () => {
    const waiters = new Set(["fleet", "sendMessage", "wait", "submitDraft"]);
    for (const command of Object.keys(COMMAND_SPECS).filter(isCommandName)) {
      const isFive = codesOnPage(command).includes(EXIT_CODE.deliveryFailed);
      expect({ command, isFive }).toEqual({ command, isFive: waiters.has(command) });
    }
    for (const command of ["declare", "start", "list", "whoami", "doctor", "version", "spawn"] as const) {
      const isThree = codesOnPage(command).includes(EXIT_CODE.unknown);
      expect({ command, isThree }).toEqual({ command, isThree: false });
    }
    expect(codesOnPage("submitDraft")).toContain(EXIT_CODE.unknown);
  });
});
