import { ASKER, FABLE, NOW_MS, OPUS, TITLE } from "./_pipe-start-scene.ts";
import { startAskOf } from "./pipe-start-call.policy.ts";
import { intentOf, type StartIntent } from "./pipe-start-intent.policy.ts";
import { type AskerNow, type IntentWriter, intentFor } from "./pipe-start-intents.service.ts";
import { createMemoryStartRecords } from "./pipe-start-records.memory.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * What the tests of the start records share (docs/architecture.md section 2.1): a writer over in-memory records that
 * says the errors it is given, and an intent as a call would leave it.
 */

const OTHER_SESSION = "local_0a0a0a0a-1111-4222-8333-444444444444";
const NOTICE_ID = "3f2c";
const CARD = "task_1";
const OTHER_CARD = "task_2";
const AT_FABLE: AskerNow = { model: FABLE, effort: "high", canApply: true };
const UNSTORED = "not stored";
const THIRD_SESSION = "local_9b9b9b9b-5555-4666-8777-888888888888";

interface Scene {
  readonly store: StartRecordStore;
  readonly writer: IntentWriter;
  readonly errors: string[];
}

function writerOver(
  store: StartRecordStore | undefined,
  errors: string[],
  more: Partial<IntentWriter> = {},
): IntentWriter {
  return {
    hostSession: ASKER,
    args: ["--effort=medium"],
    family: [OTHER_SESSION],
    store,
    onError: (line: string): void => {
      errors.push(line);
    },
    now: (): number => NOW_MS,
    uuid: (): string => NOTICE_ID,
    ...more,
  };
}

function sceneWith(more: Partial<IntentWriter> = {}): Scene {
  const store = createMemoryStartRecords();
  const errors: string[] = [];
  return { store, writer: writerOver(store, errors, more), errors };
}

function intentWith(more: Partial<StartIntent> = {}): StartIntent {
  const scene = sceneWith();
  return {
    ...intentFor(scene.writer, startAskOf({ title: TITLE, model: OPUS, effort: "low" }), AT_FABLE),
    ...more,
  };
}

/** The intent kept under `name`, its family listing each session once: how a record names its writer is tested apart. */
function storedIntent(store: StartRecordStore, name: string): StartIntent | undefined {
  const intent = intentOf(store.read(name) ?? "");
  if (intent === undefined) {
    return undefined;
  }
  return { ...intent, family: [...new Set(intent.family)] };
}

export type { Scene };
export {
  AT_FABLE,
  CARD,
  intentWith,
  NOTICE_ID,
  OTHER_CARD,
  OTHER_SESSION,
  sceneWith,
  storedIntent,
  THIRD_SESSION,
  UNSTORED,
  writerOver,
};
