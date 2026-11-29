import { describe, expect, test } from "bun:test";

/**
 * The terminal adapter against real processes and pseudo-terminals: each test runs the adapter in a child of
 * its own, so tests here may run at once.
 */

/** A test that starts a child process is given longer than the default to see it through. */
const CHILD_TIMEOUT_MS = 10_000;

/** How long the terminal may still be handing over what the child wrote last, once the child is gone. */
const HAND_OVER_MS = 2000;
const HAND_OVER_POLL_MS = 5;

test(
  "below-threshold output still has a pending completion receipt",
  async () => {
    const printed = await onTerminal([
      "const originalWrite = Bun.stdout.write.bind(Bun.stdout);",
      "const delivery = Promise.withResolvers();",
      "Bun.stdout.write = (segment) => delivery.promise.then(() => originalWrite(segment));",
      "const tty = createTtyAdapter();",
      "const isKeepingUp = tty.writeSegment('short');",
      "let isComplete = false;",
      "const completed = tty.drained().then(() => { isComplete = true; });",
      "await Promise.resolve(); await Promise.resolve();",
      "if (!isKeepingUp || isComplete) throw new Error('a high-water boolean is not output completion');",
      "delivery.resolve(); await completed;",
      "Bun.stdout.write = originalWrite;",
      `await tty.writeLast("DONE");`,
    ]);
    expect(printed).toBe("shortDONE");
  },
  CHILD_TIMEOUT_MS,
);

describe("tty.adapter write failures", () => {
  test(
    "Bun.stdout promise rejection surfaces as process failure",
    async () => {
      const adapterPath = Bun.fileURLToPath(new URL("./tty.adapter.ts", import.meta.url));
      const script = [
        `import { createTtyAdapter } from ${JSON.stringify(adapterPath)};`,
        `(Bun.stdout as unknown as { write: unknown }).write = () => Promise.reject(Object.assign(new Error("EPIPE: broken pipe, write"), { code: "EPIPE", errno: -32 }));`,
        "const tty = createTtyAdapter();",
        `tty.writeSegment("hello");`,
        "await Bun.sleep(30);",
        `console.log("done");`,
      ].join("\n");
      const child = Bun.spawn([process.execPath, "-e", script], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stderr, exitCode] = await Promise.all([
        new Response(child.stderr).text(),
        child.exited,
        new Response(child.stdout).text(),
      ]);
      expect(stderr).toContain("EPIPE");
      expect(exitCode).not.toBe(0);
    },
    CHILD_TIMEOUT_MS,
  );
});

/** Runs `body` in a child on a pseudo-terminal of its own, and returns everything the terminal received. */
async function onTerminal(body: readonly string[]): Promise<string> {
  const adapterPath = Bun.fileURLToPath(new URL("./tty.adapter.ts", import.meta.url));
  const script = [`import { createTtyAdapter } from ${JSON.stringify(adapterPath)};`, ...body].join("\n");
  let printed = "";
  const terminal = new Bun.Terminal({
    cols: 80,
    rows: 24,
    data: (_terminal: Bun.Terminal, bytes: Uint8Array): void => {
      printed += new TextDecoder().decode(bytes);
    },
  });
  try {
    const child = Bun.spawn([process.execPath, "-e", script], { terminal });
    const exitCode = await child.exited;
    if (exitCode !== 0) {
      throw new Error(`the child ended with exit code ${exitCode}; the terminal received ${printed}`);
    }
    // The child is gone, but the terminal may still be handing over what it wrote last.
    const deadline = Date.now() + HAND_OVER_MS;
    while (!printed.includes("DONE") && Date.now() < deadline) {
      await Bun.sleep(HAND_OVER_POLL_MS);
    }
    return printed;
  } finally {
    terminal.close();
  }
}

/** Far more than a terminal takes at once, so the write is still under way when the call returns. */
const LARGE = 300_000;

describe("tty.adapter writing in order", () => {
  test(
    "a short segment written after a large one reaches the terminal after it",
    async () => {
      const printed = await onTerminal([
        "const tty = createTtyAdapter();",
        `tty.writeSegment("<seat>" + "x".repeat(${LARGE}) + "</seat>");`,
        `tty.writeSegment("<next>");`,
        // Time for a write that overtook to reach the terminal first, as it did before writes waited.
        "await Bun.sleep(200);",
        `await tty.writeLast("DONE");`,
      ]);
      const seatEnd = printed.indexOf("</seat>");
      const next = printed.indexOf("<next>");
      expect(seatEnd).toBeGreaterThan(0);
      expect(next).toBeGreaterThan(seatEnd);
      expect(printed.indexOf("DONE")).toBeGreaterThan(next);
    },
    CHILD_TIMEOUT_MS,
  );
});

describe("tty.adapter keeping up", () => {
  test(
    "a segment still under way past the high-water mark says the terminal is behind, and drained says it caught up",
    async () => {
      const printed = await onTerminal([
        "const tty = createTtyAdapter();",
        `const isKeepingUp = tty.writeSegment("x".repeat(${LARGE}));`,
        "await tty.drained();",
        `const isKeepingUpAfter = tty.writeSegment("y");`,
        `await tty.writeLast("RESULT:" + isKeepingUp + ":" + isKeepingUpAfter + " DONE");`,
      ]);
      expect(printed).toContain("RESULT:false:true DONE");
    },
    CHILD_TIMEOUT_MS,
  );

  test(
    "a short segment with nothing under way keeps up",
    async () => {
      const printed = await onTerminal([
        "const tty = createTtyAdapter();",
        `const isKeepingUp = tty.writeSegment("<seat>");`,
        `await tty.writeLast("RESULT:" + isKeepingUp + " DONE");`,
      ]);
      expect(printed).toContain("RESULT:true DONE");
    },
    CHILD_TIMEOUT_MS,
  );
});

describe("tty.adapter notices", () => {
  test(
    "a notice reaches the terminal after the output before it and ahead of the output after it, and cancels a sequence left open",
    async () => {
      const printed = await onTerminal([
        "const tty = createTtyAdapter();",
        // The seat's output stops inside a CSI sequence, which would swallow the notice's first characters.
        `tty.writeSegment("<seat>" + "x".repeat(${LARGE}) + "\u001b[3");`,
        `tty.writeNotice("<notice>");`,
        `tty.writeSegment("<next>");`,
        `await tty.writeLast("DONE");`,
      ]);
      const openSequence = printed.indexOf("\u001b[3");
      const cancel = printed.indexOf("\u0018", openSequence);
      const notice = printed.indexOf("<notice>");
      expect(openSequence).toBeGreaterThan(printed.indexOf("<seat>"));
      expect(cancel).toBeGreaterThan(openSequence);
      expect(notice).toBeGreaterThan(cancel);
      expect(printed.indexOf("<next>")).toBeGreaterThan(notice);
      // The notice is a line of its own, so the seat's next output starts on the line after it.
      expect(printed.slice(notice, printed.indexOf("<next>"))).toContain("\n");
    },
    CHILD_TIMEOUT_MS,
  );
});

describe("tty.adapter writing last", () => {
  test(
    "the last segment reaches the terminal after everything written before it, and before a line printed after it",
    async () => {
      const printed = await onTerminal([
        "const tty = createTtyAdapter();",
        `tty.writeSegment("<seat>" + "x".repeat(${LARGE}) + "</seat>");`,
        `await tty.writeLast("<restore>");`,
        `console.error("<line>");`,
        `console.error("DONE");`,
      ]);
      const seatEnd = printed.indexOf("</seat>");
      const restore = printed.indexOf("<restore>");
      const line = printed.indexOf("<line>");
      expect(seatEnd).toBeGreaterThan(0);
      expect(restore).toBeGreaterThan(seatEnd);
      expect(line).toBeGreaterThan(restore);
    },
    CHILD_TIMEOUT_MS,
  );

  test(
    "a segment written before exit reaches the terminal whole, though the process ends at once",
    async () => {
      const printed = await onTerminal([
        "const tty = createTtyAdapter();",
        `process.on("exit", () => { tty.writeBeforeExit("<restore>" + "y".repeat(${LARGE}) + "DONE"); });`,
        "process.exit(0);",
      ]);
      expect(printed).toContain("<restore>");
      expect(printed.split("y").length - 1).toBe(LARGE);
      expect(printed).toContain("DONE");
    },
    CHILD_TIMEOUT_MS,
  );
});
