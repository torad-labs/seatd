import type { ChildLaunch } from "#kernel/child-launch.ts";
import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { LONG_LOG_BYTES, logBytes } from "./database-checkpoint-child.adapter.ts";

/** How often the length of the database's log is looked at. */
const LOOK_MS = 60_000;

interface DatabaseCheckpointsDeps {
  readonly path: string;
  /** How a checkpoint process of the database at `path` is started. */
  readonly launch: ChildLaunch;
  readonly clock: Pick<Clock, "setTimer" | "clearTimer">;
  readonly logger: Pick<Logger, "error">;
}

/**
 * Starts a checkpoint process whenever the database's log has grown long and none is running. One that fails is said
 * in the log and started again at the next look, the log growing until one succeeds. Disposing ends one still running.
 */
function createDatabaseCheckpoints(deps: DatabaseCheckpointsDeps): Disposable {
  const { path, launch, clock, logger } = deps;
  let running: Bun.Subprocess | undefined;
  /** How long the log was when the last checkpoint ended: a log still that long has nothing more to copy. */
  let copiedBytes = 0;
  let timer: TimerId = clock.setTimer(LOOK_MS, look);

  function end(ended: Bun.Subprocess): void {
    if (running !== ended) {
      return;
    }
    running = undefined;
    if (ended.exitCode === 0) {
      copiedBytes = logBytes(path);
    } else {
      logger.error("a database checkpoint failed; the next one starts within a minute", {
        exitCode: ended.exitCode,
        signal: ended.signalCode,
      });
    }
  }

  function start(): void {
    const checkpoint = Bun.spawn([...launch.command], {
      cwd: "/",
      env: { ...launch.env },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "inherit",
      // It says nothing; the channel's closing tells it that this daemon has ended.
      ipc: (): void => undefined,
    });
    running = checkpoint;
    // On macOS, Bun can call an `onExit` before `Bun.spawn` returns, when `running` is not this one yet.
    const onEnd = (): void => end(checkpoint);
    checkpoint.exited.then(onEnd, onEnd);
  }

  function look(): void {
    timer = clock.setTimer(LOOK_MS, look);
    const bytes = logBytes(path);
    if (running !== undefined || bytes < LONG_LOG_BYTES || bytes === copiedBytes) {
      return;
    }
    try {
      start();
    } catch (error) {
      logger.error("a database checkpoint could not be started; trying again in a minute", { error });
    }
  }

  return {
    [Symbol.dispose]: (): void => {
      clock.clearTimer(timer);
      const ended = running;
      running = undefined;
      // It hears of nothing during a copy, which a slow disk makes long.
      ended?.kill("SIGKILL");
    },
  };
}

export { createDatabaseCheckpoints };
