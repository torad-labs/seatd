import { describe, expect, test } from "bun:test";
import { TERMINAL_RESTORE } from "../session/terminal-restore.policy.ts";

/**
 * The terminal guard, run in a child process since it ends one: its own test, apart from the attach tests
 * that run in this process.
 */

/** A child that outlives its own end by a few seconds at most is a hung one. */
const CHILD_TEST_TIMEOUT_MS = 10_000;

/** The code a child exits with when nothing planned for its exit, which the guard leaves as it is. */
const UNPLANNED_EXIT_CODE = 7;

const handlerPath = Bun.fileURLToPath(new URL("./attach.handler.ts", import.meta.url));
const processEndPath = Bun.fileURLToPath(
  new URL("../adapters/process-end/process-end.adapter.ts", import.meta.url),
);

/**
 * Runs `ending` in a child whose terminal is a stand-in that prints when raw mode is turned off, and
 * prints what is written to it before the process exits on stderr, where the teardown line goes, so
 * the order of the two shows. The child's own ends reach the guard through the real adapter.
 */
async function guardedChild(ending: string): Promise<{ stdout: string; stderr: string; code: number }> {
  const script = [
    `import { installTerminalGuard } from ${JSON.stringify(handlerPath)};`,
    `import { createProcessEndAdapter } from ${JSON.stringify(processEndPath)};`,
    "let isRaw = false;",
    "const tty = { isInputTty: true, isOutputTty: true, getDimensions: async () => undefined,",
    `  enterRawMode() { isRaw = true; }, exitRawMode() { if (isRaw) console.log("restored"); isRaw = false; },`,
    "  writeSegment: () => true, drained: async () => {}, writeNotice() {}, writeLast: async () => {},",
    `  writeBeforeExit(segment) { console.error("written:" + JSON.stringify(segment)); },`,
    "  onInput: () => () => {}, onResize: () => () => {}, onDetachSignal: () => () => {} };",
    `installTerminalGuard({ seat: "agent-1", tty, output: { out: console.log, err: console.error },`,
    "  processEnd: createProcessEndAdapter() });",
    "tty.enterRawMode();",
    "setInterval(() => {}, 1000);",
    ending,
  ].join("\n");
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

const restoreWritten = `written:${JSON.stringify(TERMINAL_RESTORE)}`;

/** How many times the terminal restore was written, which the guard does once however it fires. */
const restoresIn = (stderr: string): number => stderr.split(restoreWritten).length - 1;

describe("the terminal guard", () => {
  test(
    "an uncaught error restores raw mode through the adapter that entered it, says so, and exits 1",
    async () => {
      const { stdout, stderr, code } = await guardedChild(
        `setTimeout(() => { throw new Error("boom"); }, 5);`,
      );
      expect(stdout).toContain("restored");
      expect(stderr).toContain("[attach lost: boom]");
      expect(code).toBe(1);
    },
    CHILD_TEST_TIMEOUT_MS,
  );

  test(
    "an uncaught error writes the terminal restore once, before the line that says why",
    async () => {
      const { stderr } = await guardedChild(`setTimeout(() => { throw new Error("boom"); }, 5);`);
      expect(restoresIn(stderr)).toBe(1);
      expect(stderr.indexOf(restoreWritten)).toBeLessThan(stderr.indexOf("[attach lost: boom]"));
    },
    CHILD_TEST_TIMEOUT_MS,
  );

  test(
    "an unhandled rejection restores raw mode and the terminal too",
    async () => {
      const { stdout, stderr, code } = await guardedChild(
        `setTimeout(() => { void Promise.reject(new Error("gone")); }, 5);`,
      );
      expect(stdout).toContain("restored");
      expect(restoresIn(stderr)).toBe(1);
      expect(stderr.indexOf(restoreWritten)).toBeLessThan(stderr.indexOf("[attach lost: gone]"));
      expect(code).toBe(1);
    },
    CHILD_TEST_TIMEOUT_MS,
  );

  test(
    "an exit nothing planned for restores raw mode and the terminal",
    async () => {
      const { stdout, stderr, code } = await guardedChild(
        `setTimeout(() => process.exit(${UNPLANNED_EXIT_CODE}), 5);`,
      );
      expect(stdout).toContain("restored");
      expect(restoresIn(stderr)).toBe(1);
      expect(code).toBe(UNPLANNED_EXIT_CODE);
    },
    CHILD_TEST_TIMEOUT_MS,
  );
});
