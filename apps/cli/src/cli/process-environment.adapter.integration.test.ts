import { describe, expect, test } from "bun:test";

/**
 * The process's standard output as a command that prints for as long as it runs needs it, on a real pipe: a
 * child process prints through the adapter while a reader holds the other end. A command of that kind is
 * `seatd subscribe`, which must end once whoever started it has gone.
 */

/** Far past the child's own run, which ends in well under a second. A child still running then has hung. */
const HANG_BOUND_MS = 5000;
const AS_EXPECTED_EXIT = 0;

/**
 * The writer: it writes one line and then waits for its standard input to end, which happens only after the
 * reader process has exited and closed the read end of the pipe in the kernel. Then it writes a second line
 * and reports both write outcomes on standard error.
 */
function writerScript(): string {
  const adapterPath = Bun.fileURLToPath(new URL("./process-environment.adapter.ts", import.meta.url));
  return [
    `import { createProcessEnvironment } from ${JSON.stringify(adapterPath)};`,
    "const { output } = createProcessEnvironment();",
    'const first = await output.writeOut?.("first line");',
    "await Bun.stdin.text();",
    'const second = await output.writeOut?.("second line");',
    "process.stderr.write(JSON.stringify({ first, second }));",
  ].join("\n");
}

function oneLineReaderScript(): string {
  return [
    "const reader = Bun.stdin.stream().getReader();",
    "const first = await reader.read();",
    "if (first.value !== undefined) {",
    "  await Bun.stdout.write(first.value);",
    "}",
    "process.exit(0);",
  ].join("\n");
}

describe("a line written to standard output and waited for", () => {
  test("reaches a pipe while the process still runs, and says closed once the reader has gone", async () => {
    const pipeline = '"$1" -e "$2" | { "$1" -e "$3"; exec 0<&-; printf "reader-exited\\n"; }';
    const child = Bun.spawn(
      ["/bin/sh", "-c", pipeline, "sh", process.execPath, writerScript(), oneLineReaderScript()],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const hung = setTimeout(() => child.kill(), HANG_BOUND_MS);
    try {
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let received = "";
      while (!received.includes("reader-exited\n")) {
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        received += decoder.decode(chunk.value, { stream: true });
      }
      // The writer is still waiting on its input here, and exec 0<&- has already closed the pipe's read fd.
      expect(received).toBe("first line\nreader-exited\n");

      await reader.cancel();
      child.stdin.end();

      expect(await child.exited).toBe(AS_EXPECTED_EXIT);
      expect(JSON.parse(await new Response(child.stderr).text())).toEqual({
        first: "written",
        second: "closed",
      });
    } finally {
      clearTimeout(hung);
    }
  });
});

/** The child: it prints what the environment says of its standard input, which the test holds as a pipe. */
function inputFactsScript(): string {
  const adapterPath = Bun.fileURLToPath(new URL("./process-environment.adapter.ts", import.meta.url));
  return [
    `import { createProcessEnvironment } from ${JSON.stringify(adapterPath)};`,
    "process.stdout.write(JSON.stringify(createProcessEnvironment().isStdinTty));",
  ].join("\n");
}

describe("the process as a command's environment when its standard input is a pipe", () => {
  test("it is no terminal, so nothing is asked of a person at one", async () => {
    const child = Bun.spawn([process.execPath, "-e", inputFactsScript()], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    child.stdin.end();
    const printed = await new Response(child.stdout).text();

    expect(await child.exited).toBe(AS_EXPECTED_EXIT);
    expect(JSON.parse(printed)).toBe(false);
  });
});
