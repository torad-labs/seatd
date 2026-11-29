import { expect, test } from "bun:test";

const SIGTERM_EXIT = 143;
const ADAPTER_PATH = Bun.fileURLToPath(new URL("./pipe-escape.adapter.ts", import.meta.url));

test.each([
  ["alone", ""],
  ["after another listener leaves", "SIGTERM\n"],
])("the guard handles TERM %s", async (_state, forwarded) => {
  // Dispatch the signal event in a subprocess: the real guard calls process.exit.
  const script = `
    import { createPipeEscapeDeps } from ${JSON.stringify(ADAPTER_PATH)};
    const deps = createPipeEscapeDeps({ isLinux: false, signalExit: () => ${SIGTERM_EXIT} });
    deps.guardStops();
    deps.guardStops();
    if (${forwarded.length > 0}) {
      const release = deps.onSignal((signal) => process.stdout.write(signal + "\\n"));
      process.emit("SIGTERM");
      release();
    }
    process.emit("SIGTERM");
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
  const [exit, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  expect(exit).toBe(SIGTERM_EXIT);
  expect(stdout).toBe(forwarded);
});
