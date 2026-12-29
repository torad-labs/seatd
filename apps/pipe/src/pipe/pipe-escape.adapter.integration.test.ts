import { expect, spyOn, test } from "bun:test";
import type { Delivery, ExactProcess, PidOnly, ProcessSignals } from "@seatd/host/process-signals.port";
import { parseProcessStart } from "@seatd/host/process-start";
import { createPipeEscapeDeps } from "./pipe-escape.adapter.ts";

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
      process.emit("SIGTERM", "SIGTERM");
      release();
    }
    process.emit("SIGTERM", "SIGTERM");
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
  const [exit, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  expect(exit).toBe(SIGTERM_EXIT);
  expect(stdout).toBe(forwarded);
});

const RUN_PID = 4242;
const RUN_START = parseProcessStart("48211937");

function knownRun(): ExactProcess {
  if (RUN_START === undefined) {
    throw new Error("48211937 is not a process start");
  }
  return { pid: RUN_PID, start: RUN_START };
}

/** The process table as a host answers it, whatever is asked of it, except that a signal's delivery is `delivery`. */
function signalsAnswering(delivery: Delivery): ProcessSignals {
  return {
    lifeOf: () => ({ kind: "absent" }),
    presenceOf: () => "alive",
    signal: () => delivery,
    groupPresenceOf: () => "gone",
    signalGroup: () => "gone",
  };
}

/** What the launcher wrote on its standard error while it sent the escaped run a stop. */
function saidSignalling(delivery: Delivery, run: ExactProcess | PidOnly): string {
  const said: string[] = [];
  const writing = spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array): boolean => {
    said.push(String(chunk));
    return true;
  });
  const deps = createPipeEscapeDeps({
    isLinux: true,
    signals: signalsAnswering(delivery),
    signalExit: () => 0,
  });
  try {
    deps.signalRun(run, "SIGTERM");
  } finally {
    writing.mockRestore();
  }
  return said.join("");
}
test("a stop reports refusal or uncertainty, but not successful delivery or an already gone run", () => {
  for (const delivery of ["refused", "unknown"] as const) {
    expect(saidSignalling(delivery, knownRun()), delivery).toBe(
      `seatd-pipe: SIGTERM was not sent to pid ${RUN_PID}: the system answered ${delivery}\n`,
    );
  }
  for (const delivery of ["sent", "gone"] as const) {
    expect(saidSignalling(delivery, knownRun()), delivery).toBe("");
  }
});

test("a stop for an escaped run whose start is not known is not sent, and says why", () => {
  expect(saidSignalling("sent", { pid: RUN_PID })).toBe(
    `seatd-pipe: SIGTERM was not sent to pid ${RUN_PID}: its start is not known\n`,
  );
});
