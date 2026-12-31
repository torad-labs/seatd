import type { CleanupIntent, Controller, ControllerIntent, Exit, Reducer } from "./program-data.types.ts";
import { isRecord } from "./schema.policy.ts";

function fields(value: unknown, names: readonly string[]): void {
  if (!isRecord(value) || Object.keys(value).some((key) => !names.includes(key))) {
    throw new Error(`Expected attachment fields from: ${names.join(", ")}`);
  }
}

function cleanupFields(cleanups: readonly CleanupIntent[] | undefined): void {
  for (const cleanup of cleanups ?? []) {
    fields(cleanup, ["action", "cap", "reads", "lateReads", "payload"]);
  }
}

function exitFields(exit: Exit): void {
  switch (exit.kind) {
    case "request":
      fields(exit, ["kind", "action", "reads", "cap", "caller", "payload", "onExit", "reply"]);
      cleanupFields(exit.onExit);
      if (exit.reply) {
        fields(exit.reply, ["field", "accepted", "wake"]);
        exitFields(exit.reply.wake);
      }
      return;
    case "emit":
      fields(exit, ["kind", "port", "reads", "payload", "onExit"]);
      cleanupFields(exit.onExit);
      return;
    case "awakeable":
      fields(exit, ["kind", "isTimer", "port", "deadlineMs", "onExpire", "onExit"]);
      cleanupFields(exit.onExit);
      exitFields(exit.onExpire);
      return;
    case "attach":
      fields(exit, ["kind", "port", "reads", "payload", "onExit"]);
      cleanupFields(exit.onExit);
      return;
    case "stop":
      fields(exit, ["kind", "disposition", "label", "evidence"]);
      return;
    default:
      throw new Error("Unknown exit kind");
  }
}

function intentFields(intent: ControllerIntent): void {
  if (intent.kind === "match") {
    fields(intent, ["kind", "branches"]);
    for (const branch of intent.branches) {
      fields(branch, ["guard", "intent"]);
      intentFields(branch.intent);
    }
    return;
  }
  if (intent.kind === "choose") {
    if ("options" in intent) {
      fields(intent, ["kind", "port", "context", "options", "defaultOption", "fromView"]);
      for (const option of Object.values(intent.options)) {
        exitFields(option);
      }
      return;
    }
    fields(intent, ["kind", "field", "yes", "no"]);
    exitFields(intent.yes);
    exitFields(intent.no);
    return;
  }
  exitFields(intent);
}

function controlFields(rules: readonly Controller[], reducers: readonly Reducer[]): void {
  for (const rule of rules) {
    fields(rule, [
      "id",
      "when",
      "reads",
      "emits",
      "requests",
      "chooses",
      "wakes",
      "attaches",
      "stops",
      "intent",
    ]);
    intentFields(rule.intent);
  }
  for (const reducer of reducers) {
    fields(reducer, ["id", "when", "patch", "compute"]);
  }
}

export { controlFields, fields };
