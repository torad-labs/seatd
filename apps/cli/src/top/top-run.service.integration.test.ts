import { expect, test } from "bun:test";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { DEFAULT_LEVELS } from "../roster/roster-groups.policy.ts";
import { createFakeTerminal } from "../session/_fake-terminal.ts";
import { PLAIN_LOOK } from "../style/look.policy.ts";
import { runTopView } from "./top-run.service.ts";
import { createTopScreen } from "./top-screen.service.ts";

/** The view over a terminal that refuses every write, as a closed pipe does, with no daemon to read. */
async function exitOverRefusingTerminal(): Promise<number> {
  const tty = createFakeTerminal({ writeError: new Error("EPIPE: the terminal went away") });
  const environment: CliEnvironment = {
    env: Object.fromEntries([["HOME", "/nonexistent-home"]]),
    cwd: "/",
    isStdinTty: true,
    output: { out: (): void => undefined, err: (): void => undefined },
    readStdin: (): Promise<string> => Promise.resolve(""),
  };
  const screen = createTopScreen(tty, environment.output);
  try {
    return await runTopView({
      command: { name: "top", levels: DEFAULT_LEVELS, intervalMs: 60_000 },
      environment,
      rootFlag: "/nonexistent-seatd-root",
      look: PLAIN_LOOK,
      tty,
      screen,
    });
  } finally {
    screen.release();
  }
}

test("a terminal that refuses the drawing ends the view with a failure, not as a quit", async () => {
  expect(await exitOverRefusingTerminal()).toBe(1);
});
