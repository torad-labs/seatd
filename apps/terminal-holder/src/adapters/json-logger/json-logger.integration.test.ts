import { expect, test } from "bun:test";

const LOGGER = `${import.meta.dir}/json-logger.adapter.ts`;
const STOP_SIGNALS = Bun.fileURLToPath(
  new URL("../process-signals/stop-signals.adapter.ts", import.meta.url),
);
/** Past this many failures the fatal handler stops logging, so a loop ends and can be counted. */
const LOOP_CAP = 50;

/**
 * A child whose stderr is a terminal. `logger`, `report` and `writeReport` are its own; `afterHangUp` runs once the
 * terminal's other end has closed, which is what hangs it up, and what it leaves in `report` is returned.
 */
async function hungUp(setUp: string, afterHangUp: string): Promise<unknown> {
  const path = `/tmp/seatd-holder-logger-${crypto.randomUUID()}.json`;
  const script = `
    const { createJsonLogger } = await import(${JSON.stringify(LOGGER)});
    const report = {};
    ${setUp}
    process.on("SIGHUP", async () => {
      ${afterHangUp}
      await Bun.write(${JSON.stringify(path)}, JSON.stringify(report));
      process.exit(0);
    });
    logger.info("ready");
    setInterval(() => undefined, 1_000_000);
  `;
  const ready = Promise.withResolvers<void>();
  const child = Bun.spawn([process.execPath, "--eval", script], {
    terminal: { cols: 200, rows: 24, data: (): void => ready.resolve() },
  });
  try {
    await ready.promise;
    child.terminal?.close();
    await child.exited;
    return await Bun.file(path).json();
  } finally {
    child.kill("SIGKILL");
    await Bun.file(path)
      .delete()
      .catch((error: unknown): unknown => error);
  }
}

test("lines logged once the terminal under stderr has closed leave no rejection unhandled, and the observer hears once", async () => {
  const report = await hungUp(
    `report.unhandled = [];
     report.told = [];
     process.on("unhandledRejection", (error) => report.unhandled.push(String(error)));
     const logger = createJsonLogger({ sink: Bun.stderr, level: "info", onSinkError: (error) => report.told.push(error.code) });`,
    `for (const line of ["first", "second", "third"]) {
       logger.info(line);
     }
     while (report.told.length === 0) await Bun.sleep(1);
     logger.info("later");
     await Bun.sleep(50);`,
  );
  expect(report).toEqual({ unhandled: [], told: ["EIO"] });
});

test("a holder whose fatal handler logs does not log without end once its terminal has closed", async () => {
  // The handler the holder's root gives its stop signals: each uncaught failure is logged.
  const report = await hungUp(
    `const { createStopSignals } = await import(${JSON.stringify(STOP_SIGNALS)});
     const logger = createJsonLogger({ sink: Bun.stderr, level: "info" });
     report.failures = 0;
     createStopSignals().onFatal((failure) => {
       report.failures += 1;
       if (report.failures < ${LOOP_CAP}) {
         logger.error("an uncaught failure reached the holder", { failure });
       }
     });`,
    `logger.info("one line after the hang-up");
     await Bun.sleep(200);`,
  );
  expect(report).toEqual({ failures: 0 });
});
