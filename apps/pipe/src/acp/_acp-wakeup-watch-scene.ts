import type { AgyState, TranscriptWatch } from "../adapters/agy-state/agy-state.adapter.ts";
import type { WakeupTranscriptStep } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";

/*
 * The scene of the wakeup watcher's integration tests that say which look reads a line: the real transcript files,
 * with the directory watch in the scene's hands. A real watch could begin a look of its own at any moment, and the
 * scene would then say nothing of the look it names. A look can also be held between measuring the file and reading
 * it, which is where a line written while a look is under way lands.
 */

/** A look held between measuring the transcript and reading it. */
interface HeldRead {
  /** Settles once the look has measured the file and waits to read it. */
  readonly reached: Promise<void>;
  /** Lets the look read what it measured. */
  letGo(): void;
}

/** The transcript's directory watch as the scene raises it, and a look held after it measured the file. */
interface DrivenWatch {
  readonly agy: AgyState;
  /** A change in the transcript's directory, as the watch reports one. */
  raise(): void;
  /** Holds the next look that reads, between measuring the file and reading it. */
  holdNextRead(): HeldRead;
}

/** The real transcript files under `root`, with the directory watch and the moment a look reads in the scene's hands. */
function drivenWatchOf(root: string): DrivenWatch {
  const files = createTranslatorAgyState(root, "session");
  let watching: Parameters<AgyState["watchTranscript"]>[1] | undefined;
  let held: { reached(): void; readonly gate: Promise<void> } | undefined;
  const agy: AgyState = {
    ...files,
    watchTranscript: (
      _id: string,
      callbacks: Parameters<AgyState["watchTranscript"]>[1],
    ): Promise<TranscriptWatch> => {
      watching = callbacks;
      return Promise.resolve({ close: (): void => undefined });
    },
    readTranscript: async (
      ...read: Parameters<AgyState["readTranscript"]>
    ): ReturnType<AgyState["readTranscript"]> => {
      const hold = held;
      held = undefined;
      if (hold !== undefined) {
        hold.reached();
        await hold.gate;
      }
      return await files.readTranscript(...read);
    },
  };
  return {
    agy,
    raise: (): void => watching?.onEvent(),
    holdNextRead: (): HeldRead => {
      const reached = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      held = { reached: reached.resolve, gate: gate.promise };
      return { reached: reached.promise, letGo: gate.resolve };
    },
  };
}

/** Appends `text` to the transcript as `agy` does: the file is never truncated under a look. */
async function appendTo(path: string, text: string): Promise<void> {
  await Bun.$`printf %s ${text} >> ${path}`.quiet();
}

/** A `[Message]` wakeup line from `sender`, as `agy` writes one when a background task reports. */
function wakeupLine(sender: string, summary: string): string {
  return `${JSON.stringify({ type: "SYSTEM_MESSAGE", content: `[Message] sender=${sender} content=${summary}` })}\n`;
}

/** The senders of the wakeups delivered, in the order they were delivered. */
function wakeupSendersOf(steps: readonly WakeupTranscriptStep[]): readonly (string | undefined)[] {
  return steps.flatMap((step): (string | undefined)[] => {
    if (step.kind === "wakeup_message") {
      return [step.sender];
    }
    return [];
  });
}

export { appendTo, drivenWatchOf, wakeupLine, wakeupSendersOf };
