import { describe, expect, test } from "bun:test";
import { runWaitAgainst, startWaitDaemon } from "../commands/_wait-daemon.ts";
import type { CliEnvironment } from "./cli-environment.types.ts";
import { COMMAND_SPECS, isCommandName } from "./command-spec.policy.ts";
import { EXIT_CODE_MEANINGS } from "./exit-code-meanings.policy.ts";
import { EXIT_CODE } from "./exit-codes.policy.ts";
import { exitCodesOf } from "./help-exit-codes.policy.ts";
import { runSeatd } from "./seatd-run.service.ts";

/*
 * A command's help page lists every exit code its handler can end with, and none it cannot: the codes
 * a real run ends with are read off the handler, against a stand-in daemon or none at all, and looked
 * up on the page. The global list says what each code means on every command that ends with it.
 */

/** How long the stand-in seat is given to go idle before the wait times out. */
const TIMEOUT_MS = 35;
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
  test("wait ends 5 with WAIT_TIMEOUT when the seat never reaches the state, and its page says so", async () => {
    const rig = startWaitDaemon();
    try {
      const { code, out } = await runWaitAgainst(rig, { until: ["idle"], timeoutMs: TIMEOUT_MS });
      expect(code).toBe(EXIT_CODE.deliveryFailed);
      expect(JSON.parse(out[0] ?? "{}")).toMatchObject({ error: "WAIT_TIMEOUT" });
    } finally {
      rig.stop();
    }
    expect(codesOnPage("wait")).toContain(EXIT_CODE.deliveryFailed);
    expect(exitCodesOf("wait").find((entry) => entry.code === EXIT_CODE.deliveryFailed)?.label).toContain(
      "WAIT_TIMEOUT",
    );
  });

  test("version answers 0 with no daemon; doctor and the rest end 4 there, as their pages say", async () => {
    expect(await runWithoutDaemon("version")).toBe(EXIT_CODE.ok);
    expect(codesOnPage("version")).toEqual([EXIT_CODE.ok, EXIT_CODE.usage]);
    for (const [command, ...operands] of [
      ["doctor"],
      ["whoami"],
      ["status", "demo"],
      ["wait", "demo"],
    ] as const) {
      const code = await runWithoutDaemon(command, ...operands);
      expect({ command, code }).toEqual({ command, code: EXIT_CODE.refused });
      expect(codesOnPage(command)).toContain(code);
    }
  });

  test("only the commands that wait for an outcome list 5, and only seat-addressed ones list 3", () => {
    const waiters = new Set(["sendMessage", "wait", "submitDraft"]);
    for (const command of Object.keys(COMMAND_SPECS).filter(isCommandName)) {
      const isFive = codesOnPage(command).includes(EXIT_CODE.deliveryFailed);
      expect({ command, isFive }).toEqual({ command, isFive: waiters.has(command) });
    }
    for (const command of ["declare", "start", "list", "whoami", "doctor", "version", "spawn"] as const) {
      const isThree = codesOnPage(command).includes(EXIT_CODE.unknown);
      expect({ command, isThree }).toEqual({ command, isThree: false });
    }
  });
});

describe("the global exit codes", () => {
  test("5 names every outcome that ends with it: a message, an inbox receipt and a wait's timeout", () => {
    const meaning = EXIT_CODE_MEANINGS.find(([code]) => code === String(EXIT_CODE.deliveryFailed))?.[1] ?? "";
    for (const word of ["send-message", "inbox send", "wait", "--timeout"]) {
      expect(meaning).toContain(word);
    }
  });
});
