import { ASKER, FABLE, NOW_MS, OPUS, TITLE } from "./_pipe-start-scene.ts";
import { startAskOf } from "./pipe-start-call.policy.ts";
import { intentOf, type StartIntent } from "./pipe-start-intent.policy.ts";
import { type AskerNow, type IntentWriter, intentFor } from "./pipe-start-intents.service.ts";
import { createMemoryStartRecords } from "./pipe-start-records.memory.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * What the tests of the start records share: a writer over in-memory records, and an intent as a
 * call would leave it.
 */

const OTHER_SESSION = "local_0a0a0a0a-1111-4222-8333-444444444444";
const CARD = "task_1";
const OTHER_CARD = "task_2";
const AT_FABLE: AskerNow = { model: FABLE, effort: "high", canApply: true };
const THIRD_SESSION = "local_9b9b9b9b-5555-4666-8777-888888888888";

interface Scene {
  readonly store: StartRecordStore;
  readonly writer: IntentWriter;
}

function writerOver(store: StartRecordStore | undefined): IntentWriter {
  return {
    hostSession: ASKER,
    args: ["--effort=medium"],
    family: [OTHER_SESSION],
    store,
    now: (): number => NOW_MS,
  };
}

function sceneWith(): Scene {
  const store = createMemoryStartRecords();
  return { store, writer: writerOver(store) };
}

function intentWith(more: Partial<StartIntent> = {}): StartIntent {
  const { writer } = sceneWith();
  return {
    ...intentFor(writer, startAskOf({ title: TITLE, model: OPUS, effort: "low" }), AT_FABLE),
    ...more,
  };
}

/** The intent kept under `name`. */
function storedIntent(store: StartRecordStore, name: string): StartIntent | undefined {
  return intentOf(store.read(name) ?? "");
}

export type { Scene };
export {
  AT_FABLE,
  CARD,
  intentWith,
  OTHER_CARD,
  OTHER_SESSION,
  sceneWith,
  storedIntent,
  THIRD_SESSION,
  writerOver,
};
