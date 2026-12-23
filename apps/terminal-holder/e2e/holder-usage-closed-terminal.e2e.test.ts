import { expect, test } from "bun:test";

const ENTRY = Bun.fileURLToPath(new URL("../src/holder-entry.ts", import.meta.url));
/** The code for arguments the holder does not take (holder-entry.ts). */
const USAGE_EXIT = 64;

test("a holder given arguments once the terminal under stderr has closed still exits with the usage code", async () => {
  const script = `
    process.on("SIGHUP", async () => {
      const { runHolderEntry } = await import(${JSON.stringify(ENTRY)});
      await runHolderEntry(["extra"]);
    });
    console.log("ready");
    setInterval(() => undefined, 1_000_000);
  `;
  const ready = Promise.withResolvers<void>();
  const child = Bun.spawn([process.execPath, "--eval", script], {
    terminal: { cols: 200, rows: 24, data: (): void => ready.resolve() },
  });
  try {
    await ready.promise;
    child.terminal?.close();
    expect(await child.exited).toBe(USAGE_EXIT);
  } finally {
    child.kill("SIGKILL");
  }
});
