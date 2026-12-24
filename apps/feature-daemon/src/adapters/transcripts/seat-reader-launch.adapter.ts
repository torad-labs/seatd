import type { ChildLaunch } from "#kernel/child-launch.ts";
import type { ReaderAnswer, ReaderHandlers } from "./seat-reader.types.ts";

/*
 * How the daemon starts its seat reader (10-hot-path-and-performance.md, Reading the seats): by the launch the
 * composition makes of the daemon's own build with SEAT_READER_FLAG (composition/own-build.ts), its channel the IPC
 * one Bun gives a child.
 */

/** Starts a seat reader, which answers through `onAnswer` and is told to start by the caller. */
function launchSeatReader(launch: ChildLaunch, handlers: ReaderHandlers): Bun.Subprocess {
  const reader = Bun.spawn([...launch.command], {
    cwd: "/",
    env: { ...launch.env },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
    serialization: "advanced",
    ipc: (answer: ReaderAnswer): void => {
      handlers.onAnswer(answer);
    },
  });
  // On macOS, Bun can call an `onExit` before `Bun.spawn` returns, when the caller has no reader yet.
  const onEnd = (): void => handlers.onExit();
  reader.exited.then(onEnd, onEnd);
  return reader;
}

export { launchSeatReader };
