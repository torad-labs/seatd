import type { DeclareResult, StartResult, UndeclareResult } from "@seatd/protocol/verb-results-lifecycle";
import type { KillResult } from "@seatd/protocol/verb-results-seat-input";
import type { ExtensionField } from "@seatd/protocol/verb-results-spawn";
import type { Field } from "../style/blocks.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block } from "../style/rich-line.types.ts";
import { actionBlock, named, textField } from "./action-view.policy.ts";
import { episodeFields } from "./terminal-tools-view.policy.ts";

/** A running extension's field value as a person reads it: text as it is, anything else as the JSON sent. */
function extensionText(value: ExtensionField[1]): string {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value);
}

/** Whether the wake reached the seat. A shell seat is never woken, so it is not sent for one. */
export function wakeField(isWakeSent: boolean): Field {
  if (isWakeSent) {
    return { label: "wake", value: [toned("good", "sent")] };
  }
  return { label: "wake", value: [toned("warn", "not sent")] };
}

export function declaredBlock(result: DeclareResult, look: Look): Block {
  let kind = "new";
  if (result.isUpdated) {
    kind = "updated";
  }
  return actionBlock({ look, text: ["declared ", named(result.seat), toned("dim", ` (${kind})`)] });
}

export function undeclaredBlock(result: UndeclareResult, look: Look): Block {
  if (result.isRemoved) {
    return actionBlock({ look, text: ["undeclared ", named(result.seat)] });
  }
  return actionBlock({ look, text: [named(result.seat), " had no declaration"] });
}

/**
 * A seat spawned from its declaration: its pid, a running extension's fields under the wire's own keys, whether
 * the wake was sent, and each warning the daemon gave.
 */
export function startedBlock(input: {
  readonly verb: LifecycleVerb;
  readonly result: StartResult;
  readonly look: Look;
}): Block {
  const { verb, result, look } = input;
  const fields: Field[] = [
    textField("pid", String(result.pid)),
    ...episodeFields(result),
    ...result.extensionFields.map(([key, value]) => textField(key, extensionText(value))),
    wakeField(result.isWakeSent),
    ...result.warnings.map((warning): Field => ({ label: "warning", value: [toned("warn", warning)] })),
  ];
  return actionBlock({ look, text: [`${verb} `, named(result.seat)], fields });
}

export function stoppedBlock(input: {
  readonly seat: string;
  readonly result: KillResult;
  readonly look: Look;
}): Block {
  const { seat, result, look } = input;
  if (result.isKilled) {
    return actionBlock({ look, text: ["stopped ", named(seat)] });
  }
  if (result.isProcessGone === true) {
    return actionBlock({
      look,
      text: [named(seat), " is not running (its process ended while seatd was down)"],
    });
  }
  return actionBlock({ look, text: [named(seat), " is not running"] });
}

/** The verbs that spawn a declared seat, as their line says what they did. */
export type LifecycleVerb = "started" | "resumed" | "restarted";
