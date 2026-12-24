import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import type { JsonRecord, WakeupWatcher } from "./acp.types.ts";
import type { InteractionObserver, SessionFact } from "./acp-interaction-work.types.ts";
import { recordWireOf } from "./acp-record-wire.service.ts";

/* The edges of an interaction scene (`_acp-interaction-scene.ts`): its transcript watch, and who its session speaks to. */

/** The transcript watch, counting the looks the bridge takes before a turn's end. */
function countedWakeup(): { readonly wakeup: ReturnType<typeof createFakeWakeupWatch>; looks(): number } {
  const wakeup = createFakeWakeupWatch();
  const counted = { looks: 0 };
  const { watch } = wakeup.port;
  const port = {
    watch: (options: Parameters<typeof watch>[0]): WakeupWatcher => {
      const watcher = watch(options);
      return {
        ...watcher,
        pollNow: (): Promise<void> => {
          counted.looks += 1;
          return watcher.pollNow?.() ?? Promise.resolve();
        },
      };
    },
  };
  return { wakeup: { ...wakeup, port }, looks: (): number => counted.looks };
}

interface SceneWires {
  readonly lines: AsyncIterable<string>;
  write(line: JsonRecord): void;
  observe(fact: SessionFact): void;
}

/** Who the scene's session speaks to: Desktop, or the adapter that runs it, which writes actions and reads its record. */
function sceneWires(
  options: {
    readonly isRecorded?: boolean;
    readonly alsoObserve?: InteractionObserver;
    alsoWrite?(line: JsonRecord): void;
  },
  session: { readonly lines: AsyncIterable<string>; log(line: string): void },
): SceneWires {
  const write = (line: JsonRecord): void => options.alsoWrite?.(line);
  if (options.isRecorded !== true) {
    return {
      lines: session.lines,
      write,
      observe: (fact: SessionFact): void => options.alsoObserve?.(fact),
    };
  }
  const wire = recordWireOf({ log: session.log, writeLine: write, observeInteraction: options.alsoObserve });
  return {
    lines: wire.read(session.lines),
    write: (line: JsonRecord): void => wire.deps.writeLine(line),
    observe: (fact: SessionFact): void => wire.deps.observeInteraction?.(fact),
  };
}

export { countedWakeup, sceneWires };
