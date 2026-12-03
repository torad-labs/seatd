import type { StartAsk } from "./pipe-start-call.policy.ts";
import {
  ADDRESSED_TTL_MS,
  intentOf,
  isRecordOf,
  kindOf,
  NOTICE_TTL_MS,
  type RecordKind,
  recordNameOf,
  SELF_TTL_MS,
  type StartIntent,
} from "./pipe-start-intent.policy.ts";
import { processNameOf } from "./pipe-start-launch.policy.ts";
import { effortOfArgs } from "./pipe-start-model.policy.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * The records a session's launcher leaves for the sessions it starts (`pipe-start-intent.policy.ts`). Before Claude
 * Desktop reads a `start_session` call it leaves a notice, so the new session's launcher knows a call that may be
 * its own is unanswered. When Desktop's answer names the session it addresses what was asked to that session and
 * withdraws the notice, in that order, so the new session never finds neither. What a proposal asked is kept under
 * its card, and goes when the card goes. A store that fails is said and changes nothing for the program: its call
 * and its answer pass as Desktop wrote them.
 */

/** Who writes a record, and with what it knows of its own launch. */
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

/** Runs `step` on the store, answering `otherwise` and saying so when the store fails. */
function onStore<Answer>(
  writer: IntentWriter,
  otherwise: Answer,
  step: (store: StartRecordStore) => Answer,
): Answer {
  const { store } = writer;
  if (store === undefined) {
    return otherwise;
  }
  try {
    return step(store);
  } catch (error: unknown) {
    writer.onError?.(`seatd-pipe: the start records could not be used: ${String(error)}`);
    return otherwise;
  }
}

/** What the session runs on now, and whether its mode lets a new session's launcher put a model in place. */
interface AskerNow {
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly canApply: boolean;
}

/**
 * What `ask` asks of the session it starts, with what this session runs on now. A model and effort are asked only
 * of a fresh session that a call or a proposal starts: a fork takes the caller's, by Desktop's own word, and an
 * offer's are the user's to pick on its card.
 */
function intentFor(writer: IntentWriter, ask: StartAsk, asker: AskerNow): StartIntent {
  const { hostSession, args, family } = writer;
  const madeAtMs = writer.now?.() ?? Date.now();
  const asked = { model: ask.model, effort: ask.effort };
  if (!ask.isFresh || ask.kind === "offer") {
    asked.model = undefined;
    asked.effort = undefined;
  }
  return {
    asker: hostSession,
    family: [hostSession, ...family],
    askerModel: asker.model,
    askerEffort: asker.effort ?? effortOfArgs(args),
    canApply: asker.canApply,
    title: ask.title,
    ...asked,
    isFromCard: ask.kind === "proposal" || ask.kind === "offer",
    madeAtMs,
    expiresAtMs: madeAtMs + NOTICE_TTL_MS,
  };
}

/** Leaves the notice of a call Desktop is about to read: a session of this family may be about to start. */
function leaveNotice(writer: IntentWriter, intent: StartIntent): string | undefined {
  const id = (writer.uuid ?? ((): string => crypto.randomUUID()))();
  const name = recordNameOf("notice", writer.hostSession, id);
  if (onStore<boolean>(writer, false, (store) => store.write(name, JSON.stringify(intent)))) {
    return name;
  }
  return undefined;
}

/**
 * Says what this session runs on now, for the launchers of the sessions its waiting cards start: said only while
 * it has a card waiting, and taken back when it has none.
 */
function saySelf(writer: IntentWriter, asker: AskerNow): void {
  const { hostSession, args } = writer;
  const name = recordNameOf("self", hostSession, "now");
  const hasCards = onStore<boolean>(writer, false, (store) =>
    store.names().some((kept) => isRecordOf(kept, "card", hostSession)),
  );
  if (!hasCards) {
    onStore<boolean>(writer, false, (store) => store.names().includes(name) && store.remove(name));
    return;
  }
  const madeAtMs = writer.now?.() ?? Date.now();
  const self = {
    asker: hostSession,
    askerModel: asker.model,
    askerEffort: asker.effort ?? effortOfArgs(args),
    madeAtMs,
    expiresAtMs: madeAtMs + SELF_TTL_MS,
  };
  onStore<boolean>(writer, false, (store) => store.write(name, JSON.stringify(self)));
}

/** Withdraws a notice: Desktop answered its call. */
function withdraw(writer: IntentWriter, notice: string | undefined): void {
  if (notice !== undefined) {
    onStore<boolean>(writer, false, (store) => store.remove(notice));
  }
}

/**
 * Keeps `intent` under `kind` and `id` (addressed to the session Desktop's answer named, or under the card it
 * proposed) for `lifeMs`. Answers whether it stands kept.
 */
function keepUnder(
  writer: IntentWriter,
  intent: StartIntent,
  kept: { readonly kind: "addressed" | "card"; readonly id: string; readonly lifeMs?: number },
): boolean {
  const madeAtMs = writer.now?.() ?? Date.now();
  const text = JSON.stringify({ ...intent, expiresAtMs: madeAtMs + (kept.lifeMs ?? ADDRESSED_TTL_MS) });
  const name = recordNameOf(kept.kind, writer.hostSession, kept.id);
  return onStore<boolean>(writer, false, (store) => store.write(name, text));
}

/**
 * How many waiting cards of this family would have their session named as `intent`'s is and ask for something
 * else: a card's start names no card, so none of them can be told to be its session's.
 */
function rivalCardsOf(writer: IntentWriter, intent: StartIntent): number {
  const name = processNameOf(intent.title ?? "");
  return onStore(
    writer,
    0,
    (store) =>
      store
        .names()
        .filter((kept) => kindOf(kept) === "card")
        .flatMap((kept) => intentOf(store.read(kept) ?? "") ?? [])
        .filter(
          (card) =>
            card.family.some((session) => intent.family.includes(session)) &&
            processNameOf(card.title ?? "") === name &&
            (card.model !== intent.model || card.effort !== intent.effort),
        ).length,
  );
}

/** What the waiting card `taskId` of this session asked, its title with it; nothing when no such card waits. */
function cardAsked(writer: IntentWriter, taskId: string): StartIntent | undefined {
  const card = recordNameOf("card", writer.hostSession, taskId);
  return onStore<StartIntent | undefined>(writer, undefined, (store) => intentOf(store.read(card) ?? ""));
}

/**
 * Takes what the card `taskId` asked, for the session Desktop says the card started: removing the card's record
 * is taking it, so the session's own launcher and this one never both do.
 */
function takeCard(writer: IntentWriter, taskId: string): StartIntent | undefined {
  const card = recordNameOf("card", writer.hostSession, taskId);
  const intent = cardAsked(writer, taskId);
  if (intent === undefined || !onStore<boolean>(writer, false, (store) => store.remove(card))) {
    return undefined;
  }
  return intent;
}

/** Removes the record kept under `kind` and `id`: its card is gone, or its session never said it took it. */
function forget(writer: IntentWriter, kind: "addressed" | "card", id: string): void {
  onStore<boolean>(writer, false, (store) => store.remove(recordNameOf(kind, writer.hostSession, id)));
}

/** Whether this session's launcher left records that a session started earlier may still answer or take. */
function hasOpenRecords(writer: IntentWriter): boolean {
  const kinds: readonly RecordKind[] = ["card", "addressed", "claim"];
  return onStore<boolean>(writer, false, (store) =>
    store.names().some((name) => kinds.some((kind) => isRecordOf(name, kind, writer.hostSession))),
  );
}

export type { AskerNow, IntentWriter };
export {
  cardAsked,
  forget,
  hasOpenRecords,
  intentFor,
  keepUnder,
  leaveNotice,
  rivalCardsOf,
  saySelf,
  takeCard,
  withdraw,
};
