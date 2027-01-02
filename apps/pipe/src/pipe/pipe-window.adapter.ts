import { COMPILED_MODULE_ROOT } from "@seatd/protocol/compiled-program";
import type { PipeProcessWindow } from "@seatd/protocol/pipe-stream.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { codeOf } from "@seatd/protocol/thrown-error";
import { runUntilDone } from "./pipe-stream-drain.service.ts";

/*
 * What shows a program's windows: a recorder of its own process, `seatd-window`, which the launcher holds beside the
 * program as it holds a terminal. Its lines are the program's output and what the caller writes goes to it. It knows
 * nothing of the pipe, and the pipe reads none of its lines.
 */

type Recorder = Bun.Subprocess<"pipe", "pipe", "pipe">;

/** The recorder that was named, or the one installed beside this program, or this source tree's. */
function recorderPath(): string {
  const named = Bun.env[SEATD_VARIABLE.windowRecorder.current];
  if (named !== undefined && named !== "") {
    return named;
  }
  if (import.meta.dir.startsWith(COMPILED_MODULE_ROOT)) {
    return `${process.execPath.slice(0, process.execPath.lastIndexOf("/"))}/seatd-window`;
  }
  return Bun.fileURLToPath(new URL("../../native/target/seatd-window", import.meta.url));
}

function actingFlag({ hasAccessibility }: PipeProcessWindow): readonly string[] {
  if (hasAccessibility) {
    return ["--accessibility"];
  }
  return [];
}

/** Throws, in words for the person, when this host cannot show windows. Asked before the program starts. */
function checkWindows(window: PipeProcessWindow): void {
  const path = recorderPath();
  let asked: Bun.SyncSubprocess<"ignore", "pipe">;
  try {
    asked = Bun.spawnSync([path, "--check", ...actingFlag(window)], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
  } catch (error: unknown) {
    if (codeOf(error) === "ENOENT") {
      throw new Error(
        `windows are shown by seatd-window, which seatd has for macOS only, and there is none at ${path}; a source tree makes it with bun run build-window`,
        { cause: error },
      );
    }
    throw error;
  }
  if (!asked.success) {
    throw new Error(asked.stderr.toString().trim() || `${path} --check ended with ${asked.exitCode}`);
  }
}

/**
 * Shows the windows of the program `pid` is, until that ends. It leads a group of its own: what stops the launcher's
 * group is for the program, whose last lines are still to come.
 */
function startRecorder(pid: number, window: PipeProcessWindow): Recorder {
  return Bun.spawn(
    [recorderPath(), "--of", String(pid), "--fps", String(window.fps), ...actingFlag(window)],
    { stdio: ["pipe", "pipe", "pipe"], detached: true },
  );
}

/** Several streams as one, each in its own order. At most one piece of each is held while nobody reads. */
function together(sources: readonly ReadableStream<Uint8Array>[]): ReadableStream<Uint8Array> {
  const readers = sources.map((source) => source.getReader());
  let room = Promise.withResolvers<void>();
  const copy = (
    reader: ReadableStreamDefaultReader<Uint8Array>,
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): Promise<void> =>
    runUntilDone(undefined, async () => {
      const { value } = await reader.read();
      if (value === undefined) {
        return { kind: "done" };
      }
      if ((controller.desiredSize ?? 0) <= 0) {
        await room.promise;
      }
      controller.enqueue(value);
      return { kind: "continue", next: undefined };
    });
  const makeRoom = (): void => {
    room.resolve();
    room = Promise.withResolvers();
  };
  return new ReadableStream<Uint8Array>({
    start: (controller: ReadableStreamDefaultController<Uint8Array>): void => {
      void Promise.all(readers.map((reader) => copy(reader, controller)))
        .then(() => controller.close())
        .catch((error: unknown) => controller.error(error));
    },
    pull: makeRoom,
    cancel: async (): Promise<void> => {
      makeRoom();
      await Promise.all(readers.map((reader) => reader.cancel()));
    },
  });
}

export { checkWindows, startRecorder, together };
