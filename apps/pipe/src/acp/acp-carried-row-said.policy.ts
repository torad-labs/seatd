import type { JsonRecord, JsonValue } from "./acp-json.types.ts";
import { launchNameOfTask } from "./acp-launch-witness.policy.ts";

/*
 * What a row's record says of its invocation, beyond the ids every row record holds
 * (`acp-carried-records.policy.ts`): which invocation the row is of, and what `agy` named that invocation's task.
 * Each is written when it is known and read back only as what a record may say, so a record written before either
 * was reads back as it was. Nothing here does I/O.
 */

/** Which invocation a row is of, as its record says it: a name `agy` gave, and which use of that name it is. */
const INVOCATION = /^(?<name>[\w/-]+)#[1-9]\d{0,8}$/u;

/** What a record says where it must say a name and says no text: a name nothing has. */
const NO_NAME = "";

/** What a row's record says of its invocation; nothing for what it does not say. */
interface RowSaid {
  readonly invocation: string | undefined;
  readonly task: string | undefined;
}

/** Whether `said` is an invocation as a row's record says one: of a name a launch can be announced under. */
function isInvocation(said: string): boolean {
  const name = INVOCATION.exec(said)?.groups?.name;
  return name !== undefined && launchNameOfTask(name) !== undefined;
}

/** What a record says where it says a name: the text, nothing when it says nothing, a name nothing has otherwise. */
function nameSaid(said: JsonValue | undefined): string | undefined {
  if (said === undefined || typeof said === "string") {
    return said;
  }
  return NO_NAME;
}

/** What a record says of its row's invocation, as it stands there: `isRowSaid` says whether a record may say it. */
function rowSaidIn(record: JsonRecord): RowSaid {
  return { invocation: nameSaid(record.invocation), task: nameSaid(record.task) };
}

/**
 * Whether what is said of a row's invocation is what a record may say: an invocation of a name a launch can be
 * announced under, and a task by a name one can be. What is not said is always allowed.
 */
function isRowSaid(said: Partial<RowSaid>): boolean {
  return (
    (said.invocation === undefined || isInvocation(said.invocation)) &&
    (said.task === undefined || launchNameOfTask(said.task) !== undefined)
  );
}

/** What a row is told of its invocation by what its record says, and no more: an earlier record's row is as it was. */
function rowSaidFields(said: RowSaid): { readonly invocation?: string; readonly task?: string } {
  let fields: { readonly invocation?: string; readonly task?: string } = {};
  if (said.invocation !== undefined) {
    fields = { ...fields, invocation: said.invocation };
  }
  if (said.task !== undefined) {
    fields = { ...fields, task: said.task };
  }
  return fields;
}

export { isRowSaid, rowSaidFields, rowSaidIn };
