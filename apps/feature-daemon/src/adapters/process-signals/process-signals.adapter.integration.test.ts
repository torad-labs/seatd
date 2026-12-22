import { describe, expect, test } from "bun:test";

const ADAPTER_PATH = `${import.meta.dir}/process-signals.adapter.ts`;
/** The exit code the child's fatal handler sets, so the test can tell that the handler ran. */
const FATAL_EXIT_CODE = 3;

interface SignalChild {
  readonly child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  /** Reads the child's output until a line equals `line`. */
  waitForLine(line: string): Promise<void>;
  /** The rest of the child's output, as lines, once it has ended. */
  lines(): Promise<readonly string[]>;
}

/**
 * Runs `body` in a child Bun process with the adapter built as `signals`. The child stays alive on
 * an interval that `release()` clears, so it exits on its own, with its output flushed, once the
 * code under test lets it go.
 */
function startChild(body: string): SignalChild {
  const script = `
    import { createProcessSignalsAdapter } from ${JSON.stringify(ADAPTER_PATH)};
    const signals = createProcessSignalsAdapter();
    const keepAlive = setInterval(() => undefined, 60_000);
    const release = () => clearInterval(keepAlive);
    ${body}
    console.log("ready");
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  const decoder = new TextDecoder();
  const reader = child.stdout.getReader();
  let output = "";

  /** Reads the child's output until a line equals `line`. */
  async function waitForLine(line: string): Promise<void> {
    while (!output.split("\n").includes(line)) {
      const chunk = await reader.read();
      if (chunk.done) {
        throw new Error(`the child ended before printing ${line}; it printed ${JSON.stringify(output)}`);
      }
      output += decoder.decode(chunk.value, { stream: true });
    }
  }

  async function lines(): Promise<readonly string[]> {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      output += decoder.decode(chunk.value, { stream: true });
    }
    return output.split("\n").filter((line) => line !== "");
  }

  return { child, waitForLine, lines };
}

describe("process-signals adapter shutdown disposal, in a child process", () => {
  test("shutdown receives both signals, and disposal leaves an independent listener usable", async () => {
    const { child, waitForLine, lines } = startChild(`
      let disposed = false;
      process.on("SIGTERM", () => {
        if (disposed) {
          console.log("independent SIGTERM");
          release();
        }
      });
      signals.onShutdown((signal) => {
        console.log("shutdown " + signal);
        if (signal === "SIGINT") {
          signals[Symbol.dispose]();
          disposed = true;
          console.log("disposed");
        }
      });
    `);
    await waitForLine("ready");

    child.kill("SIGTERM");
    await waitForLine("shutdown SIGTERM");
    child.kill("SIGINT");
    await waitForLine("disposed");
    child.kill("SIGTERM");

    expect(await child.exited).toBe(0);
    expect(child.signalCode).toBeNull();
    expect(await lines()).toEqual([
      "ready",
      "shutdown SIGTERM",
      "shutdown SIGINT",
      "disposed",
      "independent SIGTERM",
    ]);
  });
});

describe("process-signals adapter, in a child process", () => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    test(`${signal} reaches the shutdown handler and does not end the process by itself`, async () => {
      const { child, waitForLine, lines } = startChild(`
        signals.onShutdown((signal) => {
          console.log("shutdown " + signal);
          release();
        });
      `);
      await waitForLine("ready");
      child.kill(signal);

      expect(await child.exited).toBe(0);
      expect(child.signalCode).toBeNull();
      expect(await lines()).toEqual(["ready", `shutdown ${signal}`]);
    });
  }

  test("each SIGHUP reaches the reload handler and does not end the process", async () => {
    const { child, waitForLine, lines } = startChild(`
      let reloads = 0;
      signals.onReload(async () => {
        reloads += 1;
        console.log("reload " + reloads);
        if (reloads === 2) {
          release();
        }
      });
    `);
    await waitForLine("ready");
    child.kill("SIGHUP");
    await waitForLine("reload 1");
    child.kill("SIGHUP");

    expect(await child.exited).toBe(0);
    expect(child.signalCode).toBeNull();
    expect(await lines()).toEqual(["ready", "reload 1", "reload 2"]);
  });

  test("once disposed, SIGHUP ends the process as it does by default", async () => {
    const { child, waitForLine } = startChild(`
      signals.onReload(async () => console.log("reload"));
      signals[Symbol.dispose]();
    `);
    await waitForLine("ready");
    child.kill("SIGHUP");

    await child.exited;
    expect(child.signalCode).toBe("SIGHUP");
  });

  test("a thrown error nothing caught reaches the fatal handler", async () => {
    const { child, waitForLine, lines } = startChild(`
      signals.onFatal((error) => {
        console.log("fatal " + error.message);
        process.exitCode = ${FATAL_EXIT_CODE};
        release();
      });
      setTimeout(() => { throw new Error("boom"); }, 0);
    `);
    await waitForLine("ready");

    expect(await child.exited).toBe(FATAL_EXIT_CODE);
    expect(await lines()).toEqual(["ready", "fatal boom"]);
  });

  test("a rejection nothing handled reaches the fatal handler", async () => {
    const { child, waitForLine, lines } = startChild(`
      signals.onFatal((error) => {
        console.log("fatal " + error.message);
        process.exitCode = ${FATAL_EXIT_CODE};
        release();
      });
      void Promise.reject(new Error("late"));
    `);
    await waitForLine("ready");

    expect(await child.exited).toBe(FATAL_EXIT_CODE);
    expect(await lines()).toEqual(["ready", "fatal late"]);
  });

  test("once disposed, SIGTERM ends the process as it does by default", async () => {
    const { child, waitForLine } = startChild(`
      signals.onShutdown(() => console.log("shutdown"));
      signals[Symbol.dispose]();
    `);
    await waitForLine("ready");
    child.kill("SIGTERM");

    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
  });
});

/*
 * A terminal that closes hangs up what runs in it, so the reload that SIGHUP starts is the one whose failure has a
 * closed stderr to be said on.
 */
test("a reload that fails once the terminal under stderr has closed leaves no rejection unhandled", async () => {
  const report = `/tmp/seatd-reload-${crypto.randomUUID()}.json`;
  const script = `
    const { createProcessSignalsAdapter } = await import(${JSON.stringify(ADAPTER_PATH)});
    const signals = createProcessSignalsAdapter();
    const failures = [];
    signals.onFatal((failure) => failures.push(String(failure)));
    signals.onReload(async () => {
      setTimeout(async () => {
        await Bun.write(${JSON.stringify(report)}, JSON.stringify(failures));
        process.exit(0);
      }, 100);
      throw new Error("the configuration would not load");
    });
    console.log("ready");
    setInterval(() => undefined, 60_000);
  `;
  const ready = Promise.withResolvers<void>();
  const child = Bun.spawn([process.execPath, "--eval", script], {
    terminal: { cols: 200, rows: 24, data: (): void => ready.resolve() },
  });
  try {
    await ready.promise;
    child.terminal?.close();
    await child.exited;
    expect(await Bun.file(report).json()).toEqual([]);
  } finally {
    child.kill("SIGKILL");
    await Bun.file(report)
      .delete()
      .catch((error: unknown): unknown => error);
  }
});
