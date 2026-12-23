import { pipeBindings } from "../composition/pipe-bindings.ts";
import { hostProcesses, pipeHost } from "../composition/platform.ts";
import { createPipeProcessDeps } from "../pipe/pipe-process.adapter.ts";
import { runPipe } from "../pipe/pipe-run.service.ts";

/*
 * `seatd-pipe`, sent one real SIGTERM at a moment of its start that nobody outside it could hit on purpose. The first
 * argument names the moment: `listening`, as soon as it hears signals, or `started`, as soon as its program is there,
 * which is when it first asks the host about it.
 */

const ARGV_OFFSET = 2;
const [moment, ...args] = Bun.argv.slice(ARGV_OFFSET);
const processes = hostProcesses();
if (processes === undefined) {
  throw new Error("this host tells of no processes");
}
let isTold = false;
function stopAt(now: "listening" | "started"): void {
  if (now === moment && !isTold) {
    isTold = true;
    process.kill(process.pid, "SIGTERM");
  }
}
// Without the host's events, it asks about its program in the same turn as it starts it.
const { openProcessEvents: _events, ...deps } = createPipeProcessDeps(
  {
    ...pipeHost(),
    processes: {
      ...processes,
      identity(pid: number): ReturnType<typeof processes.identity> {
        stopAt("started");
        return processes.identity(pid);
      },
    },
  },
  pipeBindings.process,
);
process.exit(
  await runPipe(args, {
    ...deps,
    onSignal(forward: (signal: string) => void): () => void {
      const release = deps.onSignal(forward);
      stopAt("listening");
      return release;
    },
  }),
);
