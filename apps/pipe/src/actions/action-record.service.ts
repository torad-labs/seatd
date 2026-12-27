import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import { fingerprint } from "./action-fingerprint.service.ts";
import { type Entry, type Ledger, lookup } from "./action-ledger.machine.ts";
import type { ActionDriver } from "./action-server.port.ts";
import type { CurrentEntity } from "./pipe-capability.policy.ts";

/*
 * What is written down of an action. An answer to a prompt may be a secret, and one that names the wrong prompt is
 * recorded as the refusal it gets. So is one of a kind the pipe does not take, such as `question`, which adapters call
 * it. So an answer is written whole only when it names, as its target and in itself, a
 * prompt the program is known to have asked for nothing secret. Any other is withheld: `[secret]` stands for what it
 * says, and its fingerprint is taken without that too, since a short secret can be guessed from a digest. So of a
 * withheld answer a retry is known by its id and by what it answers, and one that says something else is given the
 * first one's receipt. Whoever admitted the action keeps it whole, in memory only.
 */

const SECRET = "[secret]";
/** What an answer says of itself, and a decision, which is no secret. */
const SHOWN: ReadonlySet<string> = new Set(["native", "prompt", "call", "callFingerprint", "decision"]);

const ANSWERS: ReadonlySet<string> = new Set(["answer_prompt", "answer_question", "permission", "question"]);

function live(driver: ActionDriver, action: PipeAction): CurrentEntity | undefined {
  if (action.targetEntity === undefined) {
    return undefined;
  }
  return driver.entity(action.targetEntity);
}

function isAnswer({ kind, payload }: PipeAction): boolean {
  return ANSWERS.has(kind) || (isJsonObjectValue(payload) && payload.answers !== undefined);
}

function isWithheld(action: PipeAction, driver: ActionDriver): boolean {
  const { payload, targetEntity } = action;
  if (!isAnswer(action)) {
    return false;
  }
  return !(
    targetEntity?.kind === "prompt" &&
    isJsonObjectValue(payload) &&
    payload.prompt === targetEntity.id &&
    driver.asksNoSecret?.(targetEntity.id) === true
  );
}

/** The names of the answers stay, so that what was asked can be told. */
function shownOf(name: string, value: JsonValue): JsonValue {
  if (SHOWN.has(name)) {
    return value;
  }
  if (name === "answers" && isJsonObjectValue(value)) {
    return withheldIn(Object.keys(value));
  }
  return SECRET;
}

function withheldIn(names: readonly string[]): JsonObject {
  return Object.fromEntries(names.map((name) => [name, SECRET]));
}

function withoutAnswer(action: PipeAction): PipeAction {
  const { payload } = action;
  if (!isJsonObjectValue(payload)) {
    return { ...action, payload: SECRET };
  }
  const shown = Object.entries(payload).map(([name, value]) => [name, shownOf(name, value)]);
  return { ...action, payload: Object.fromEntries(shown) };
}

/** How `action` is known again. A retry is told by how the first was kept, whatever is known of its prompt by now. */
function markOf(
  ledger: Ledger,
  action: PipeAction,
  driver: ActionDriver,
): Pick<Entry, "fingerprint" | "isWithheld"> {
  const prior = lookup(ledger, action) ?? { isWithheld: isWithheld(action, driver) };
  if (prior.isWithheld === true) {
    return { fingerprint: fingerprint(withoutAnswer(action)), isWithheld: true };
  }
  return { fingerprint: fingerprint(action) };
}

function recordedAction({ action, isWithheld: isKeptOut }: Entry): PipeAction {
  if (isKeptOut === true) {
    return withoutAnswer(action);
  }
  return action;
}

/** What to put on record with the receipt `row` has now: its action, once, as it is admitted. */
function admittedIn(row: Entry): PipeAction | undefined {
  if (row.admission === row.receipt.seq) {
    return structuredClone(recordedAction(row));
  }
  return undefined;
}

/** The ledger as it is written down. A grant for one exact answer holds digests of it, and goes with it. */
function recorded(ledger: Ledger): Ledger {
  const rows = ledger.rows.map((row) => {
    if (row.isWithheld !== true) {
      return row;
    }
    const { grant, ...rest } = row;
    return { ...rest, action: recordedAction(row) };
  });
  return { ...ledger, rows };
}

export { admittedIn, live, markOf, recorded };
