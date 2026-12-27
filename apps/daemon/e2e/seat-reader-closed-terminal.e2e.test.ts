import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";

const ENTRY = Bun.fileURLToPath(new URL("../src/daemon-entry.ts", import.meta.url));
/*
 * Two builds that differ, so the reader has a mismatch to say: the one it is given as its own, as a compiled program
 * has it written in, and the one its starter names. A reader run from source compares itself with nothing.
 */
const OWN_BUILD = { version: "1.0.0", commit: null, dirty: null, id: "reader" };
const STARTER_BUILD = JSON.stringify({ ...OWN_BUILD, kind: "built", bun: Bun.version, id: "starter" });
const ASK_EVERY_MS = 20;

/*
 * A seat reader inherits its daemon's stderr. Once the terminal under it has closed, the reader still has to start.
 */
test("a seat reader whose stderr terminal has closed still starts serving, its build mismatch unsaid", async () => {
  const script = `
    process.on("SIGHUP", async () => {
      const { runDaemonEntry } = await import(${JSON.stringify(ENTRY)});
      await runDaemonEntry(["--seat-reader"]);
    });
    console.log("ready");
    setInterval(() => undefined, 1_000_000);
  `;
  const ready = Promise.withResolvers<void>();
  const serving = Promise.withResolvers<"serving">();
  const define = `SEATD_BUILD=${JSON.stringify(JSON.stringify(OWN_BUILD))}`;
  const child = Bun.spawn([process.execPath, "--define", define, "--eval", script], {
    env: { ...Bun.env, [SEATD_VARIABLE.starterBuild.current]: STARTER_BUILD },
    terminal: { cols: 200, rows: 24, data: (): void => ready.resolve() },
    ipc: (answer: { readonly kind: string }): void => {
      if (answer.kind === "ready") {
        serving.resolve("serving");
      }
    },
  });
  let asking: ReturnType<typeof setInterval> | undefined;
  try {
    await ready.promise;
    child.terminal?.close();
    // The reader listens only once it runs, so the start order is repeated until it answers or dies.
    asking = setInterval(() => child.send({ kind: "start", homeDir: "/tmp" }), ASK_EVERY_MS);
    const ended = child.exited.then((code) => `ended with code ${code}`);
    expect(await Promise.race([serving.promise, ended])).toBe("serving");
  } finally {
    clearInterval(asking);
    child.kill("SIGKILL");
    await child.exited;
  }
});
