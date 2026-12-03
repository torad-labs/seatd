import { proposedTaskOf, type StartAsk } from "./pipe-start-call.policy.ts";
import {
  intentNameOf,
  intentOf,
  intentTtlMs,
  isIntentBy,
  type StartIntent,
} from "./pipe-start-intent.policy.ts";
import { effortOfArgs } from "./pipe-start-model.policy.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * The intents a session's launcher leaves for the sessions it starts (`pipe-start-intent.policy.ts`): written before
 * Claude Desktop reads the `start_session` call, kept under a proposal card's id once Desktop names the card, so
 * that the card's dismissal removes it and its start, days later, still finds it.
 */

/** Who writes an intent, and with what it knows of its own launch. */
interface IntentWriter {
  /** The Desktop session this launcher runs. */
  readonly hostSession: string;
  /** The program's own launch arguments, as Desktop gave them. */
  readonly args: readonly string[];
  /** The sessions whose notes folder Desktop gave this launch. */
  readonly family: readonly string[];
  readonly store: StartRecordStore | undefined;
  onError?(line: string): void;
  now?(): number;
  uuid?(): string;
}

/**
 * Writes this session's intent for the session `ask` starts, answering the record it is kept under. `asker` is
 * what this session runs on now and whether its mode lets the new session's launcher put the model in place.
 */
function leaveIntent(
  writer: IntentWriter,
  ask: StartAsk,
  asker: { readonly askerModel: string | undefined; readonly canApply: boolean },
): string | undefined {
  const { store, hostSession, args, family } = writer;
  if (store === undefined || ask.title === undefined || !ask.isLocalFresh) {
    return undefined;
  }
  const madeAtMs = writer.now?.() ?? Date.now();
  const intent: StartIntent = {
    asker: hostSession,
    family: [hostSession, ...family],
    askerModel: asker.askerModel,
    askerEffort: effortOfArgs(args),
    canApply: asker.canApply,
    title: ask.title,
    model: ask.model,
    effort: ask.effort,
    taskId: undefined,
    madeAtMs,
    expiresAtMs: madeAtMs + intentTtlMs(ask.kind === "proposal"),
  };
  const name = intentNameOf(hostSession, (writer.uuid ?? ((): string => crypto.randomUUID()))());
  if (store.write(name, JSON.stringify(intent))) {
    return name;
  }
  writer.onError?.(`seatd-pipe: could not leave the model asked for session "${ask.title}"`);
  return undefined;
}

/** Whether this session left an intent for the card `taskId`, so its start is worth waiting on. */
function hasCardIntent(
  writer: Pick<IntentWriter, "store" | "hostSession">,
  cards: ReadonlyMap<string, string>,
  taskId: string | undefined,
): boolean {
  const { store, hostSession } = writer;
  return (
    taskId !== undefined &&
    (cards.has(taskId) ||
      (store?.names() ?? []).some(
        (name) => isIntentBy(name, hostSession) && intentOf(store?.read(name) ?? "")?.taskId === taskId,
      ))
  );
}

/** Keeps the intent `name` under the card Desktop's answer `text` names, answering that card's id. */
function keepCardIntent(
  store: StartRecordStore | undefined,
  name: string | undefined,
  text: string,
): string | undefined {
  const taskId = proposedTaskOf(text);
  if (taskId === undefined || name === undefined || store === undefined) {
    return undefined;
  }
  const intent = intentOf(store.read(name) ?? "");
  if (intent === undefined) {
    return undefined;
  }
  store.write(name, JSON.stringify({ ...intent, taskId }));
  return taskId;
}

export type { IntentWriter };
export { hasCardIntent, keepCardIntent, leaveIntent };
