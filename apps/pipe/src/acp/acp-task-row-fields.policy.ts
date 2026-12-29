import { agyTaskOf, launchNameOfTask } from "./acp-launch-witness.policy.ts";
import type { RowStop, TaskLifecycle } from "./acp-task-lifecycle.types.ts";

/*
 * What an invocation's rows are recorded with of the invocation itself, read from its record alone
 * (`acp-task-launch.service.ts` records them): its task's name, which invocation it is, the call its task's row was
 * left of, and what a Stop did to it.
 */

/**
 * The name `agy` gave the invocation's task, as its rows are recorded with it: what a launch found under its call's
 * id must have been announced as to be its (`acp-launch-owner.policy.ts`), told again wherever its rows are read.
 * Nothing while it has none, and for a name no record may hold.
 */
function taskOf(record: TaskLifecycle): string | undefined {
  if (record.alias === undefined || launchNameOfTask(record.alias) === undefined) {
    return undefined;
  }
  return agyTaskOf(record.alias);
}

/**
 * Which invocation of its connection a record is, as its rows are recorded with it: the id `agy` gave its call (the
 * name of its task, for a task no call was tied to) and which use of that it is. Two rows that say the same are one
 * invocation's, and are told so wherever they are read again.
 */
function invocationOf(record: TaskLifecycle): string | undefined {
  if (launchNameOfTask(record.callId) === undefined) {
    // No name a record may hold: the row is recorded as one whose invocation is not told.
    return undefined;
  }
  return `${record.callId}#${record.sequence}`;
}

/**
 * The drawn call the invocation's row known by `name` was left of, by the id Desktop knows that call by: for the
 * row of the task a command's call left running. Nothing for the call's own row, and for a task no command's call
 * was tied to. Desktop is told such a row under this call (`desktop-task-row-call.policy.ts`).
 */
function leftOfCall(record: TaskLifecycle, name: string): string | undefined {
  if (record.hasCall && record.kind === "command" && name !== record.faceId) {
    return record.faceId;
  }
  return undefined;
}

/** The same as the row's record keeps it, so that the row is shown again as that call's: an id a record may hold. */
function recordedCallOf(record: TaskLifecycle, name: string): string | undefined {
  const call = leftOfCall(record, name);
  if (call === undefined || launchNameOfTask(call) === undefined) {
    return undefined;
  }
  return call;
}

/** What a Stop of the invocation did to its own launch, as its rows' records keep it (`RowStop`). */
function stopOf(record: TaskLifecycle): RowStop | undefined {
  if (record.signalledLaunch === undefined || record.signalledLaunch !== record.launch) {
    return undefined;
  }
  if (record.isFailedAfterStop === true) {
    return "failed";
  }
  return "signalled";
}

export { invocationOf, leftOfCall, recordedCallOf, stopOf, taskOf };
