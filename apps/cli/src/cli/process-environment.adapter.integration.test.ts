import { describe, expect, test } from "bun:test";

/**
 * The process's standard output as a command that prints for as long as it runs needs it, on a real pipe: a
 * child process prints through the adapter while this test holds the other end. A command of that kind is
 * `seatd subscribe`, which must end once whoever started it has gone.
 */

/** Far past the child's own run, which ends in well under a second. A child still running then has hung. */
const HANG_BOUND_MS = 5000;
/** What the child exits with when both writes ended as the test expects, and when either did not. */
const AS_EXPECTED_EXIT = 0;
const NOT_AS_EXPECTED_EXIT = 7;

/**
 * The child: it writes one line and then waits for its standard input to end, which is how the test says
 * the reader of its output has gone. Then it writes a second line, and its exit code says how the two
 * writes ended.
 */
function childScript(): string {
  const adapterPath = Bun.fileURLToPath(new URL("./process-environment.adapter.ts", import.meta.url));
  return [
    `import { createProcessEnvironment } from ${JSON.stringify(adapterPath)};`,
    "const { output } = createProcessEnvironment();",
    'const first = await output.writeOut?.("first line");',
    "await Bun.stdin.text();",
    'const second = await output.writeOut?.("second line");',
    `const isAsExpected = first === "written" && second === "closed";`,
    `process.exit(isAsExpected ? ${AS_EXPECTED_EXIT} : ${NOT_AS_EXPECTED_EXIT});`,
  ].join("\n");
}

describe("a line written to standard output and waited for", () => {
  test("reaches a pipe while the process still runs, and says closed once the reader has gone", async () => {
    const child = Bun.spawn([process.execPath, "-e", childScript()], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const hung = setTimeout(() => child.kill(), HANG_BOUND_MS);
    try {
      const reader = child.stdout.getReader();
      // The child is still waiting on its input here, so the line did not wait for the process to end.
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toBe("first line\n");

      await reader.cancel();
      child.stdin.end();

      expect(await child.exited).toBe(AS_EXPECTED_EXIT);
      expect(await new Response(child.stderr).text()).toBe("");
    } finally {
      clearTimeout(hung);
    }
  });
});

/** The child: it prints what the environment says of the three streams it was started with, as one JSON line. */
function factsScript(): string {
  const adapterPath = Bun.fileURLToPath(new URL("./process-environment.adapter.ts", import.meta.url));
  return [
    `import { createProcessEnvironment } from ${JSON.stringify(adapterPath)};`,
    "const { isStdinTty, streams } = createProcessEnvironment();",
    "process.stdout.write(JSON.stringify({ isStdinTty, streams }));",
  ].join("\n");
}

describe("the process as a command's environment when its three streams are pipes", () => {
  test("none of them is a terminal and none has a width, so nothing is drawn for a terminal or asked of one", async () => {
    const child = Bun.spawn([process.execPath, "-e", factsScript()], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const printed = await new Response(child.stdout).text();

    expect(await child.exited).toBe(AS_EXPECTED_EXIT);
    expect(JSON.parse(printed)).toEqual({
      isStdinTty: false,
      streams: { out: { isTty: false }, err: { isTty: false } },
    });
  });
});
