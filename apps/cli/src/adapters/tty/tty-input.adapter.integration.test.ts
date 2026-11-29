import { describe, expect, test } from "bun:test";

/**
 * The terminal adapter's input and its detach signals, against real child processes: each test runs the
 * adapter in a child of its own, so tests here may run at once.
 */

/** A test that starts a child process is given longer than the default to see it through. */
const CHILD_TIMEOUT_MS = 10_000;

/** "é" in UTF-8 is two bytes, which a keyboard read may deliver one at a time. */
const E_ACUTE_LEAD_BYTE = 0xc3;
const E_ACUTE_TRAIL_BYTE = 0xa9;

const adapterPath = Bun.fileURLToPath(new URL("./tty.adapter.ts", import.meta.url));

/**
 * Runs `setup` in a child, which prints `ready` once its listener is on, then sends the child `signal`.
 * Answers what the child printed and how it ended.
 */
async function signalled(
  setup: string,
  signal: NodeJS.Signals,
): Promise<{ stdout: string; code: number; signalCode: unknown }> {
  const script = [
    `import { createTtyAdapter } from ${JSON.stringify(adapterPath)};`,
    "const tty = createTtyAdapter();",
    setup,
    "setInterval(() => {}, 1000);",
    `console.log("ready");`,
  ].join("\n");
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let stdout = "";
  while (!stdout.includes("ready\n")) {
    const next = await reader.read();
    if (next.done) {
      break;
    }
    stdout += decoder.decode(next.value, { stream: true });
  }
  child.kill(signal);
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    stdout += decoder.decode(next.value, { stream: true });
  }
  const code = await child.exited;
  return { stdout, code, signalCode: child.signalCode };
}

describe("tty.adapter onInput", () => {
  test(
    "hands each keyboard read over as its bytes, so a character split between reads arrives whole",
    async () => {
      const script = [
        `import { createTtyAdapter } from ${JSON.stringify(adapterPath)};`,
        "createTtyAdapter().onInput((bytes) => console.log(JSON.stringify([...bytes])));",
      ].join("\n");
      const child = Bun.spawn([process.execPath, "-e", script], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let printed = "";
      const readLines = async (count: number): Promise<void> => {
        while (printed.split("\n").filter((line) => line.length > 0).length < count) {
          const next = await reader.read();
          if (next.done) {
            return;
          }
          printed += decoder.decode(next.value, { stream: true });
        }
      };
      // "é" is 0xC3 0xA9. The first byte goes alone, and the second only once the first read was handed over.
      child.stdin.write(Uint8Array.of(E_ACUTE_LEAD_BYTE));
      await child.stdin.flush();
      await readLines(1);
      child.stdin.write(Uint8Array.of(E_ACUTE_TRAIL_BYTE));
      await child.stdin.flush();
      await readLines(2);
      await child.stdin.end();
      child.kill();
      await child.exited;
      const reads = printed
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line): number[] => JSON.parse(line));
      expect(reads).toEqual([[E_ACUTE_LEAD_BYTE], [E_ACUTE_TRAIL_BYTE]]);
      expect(new TextDecoder().decode(Uint8Array.from(reads.flat()))).toBe("é");
    },
    CHILD_TIMEOUT_MS,
  );
});

describe("tty.adapter onDetachSignal", () => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    test(
      `${signal} reaches the listener instead of ending the process`,
      async () => {
        const ended = await signalled(
          `tty.onDetachSignal(() => { console.log("detached"); process.exit(0); });`,
          signal,
        );
        expect(ended.stdout).toContain("detached");
        expect(ended.signalCode).toBeNull();
        expect(ended.code).toBe(0);
      },
      CHILD_TIMEOUT_MS,
    );
  }

  test(
    "once the listener is removed, the signal ends the process as it would have",
    async () => {
      const ended = await signalled(`tty.onDetachSignal(() => console.log("detached"))();`, "SIGTERM");
      expect(ended.stdout).not.toContain("detached");
      expect(ended.signalCode).toBe("SIGTERM");
    },
    CHILD_TIMEOUT_MS,
  );
});
