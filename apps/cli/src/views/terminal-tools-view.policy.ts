import type { SignalChannelResult, WaitForResult } from "@seatd/protocol/verb-channels";
import type { LogOutputResult } from "@seatd/protocol/verb-output-log";
import type { SpawnResult } from "@seatd/protocol/verb-results-spawn";
import type { Field } from "../style/blocks.policy.ts";
import type { Look } from "../style/look.policy.ts";
import type { Block } from "../style/rich-line.types.ts";
import { actionBlock, named, textField, yesNoField } from "./action-view.policy.ts";

/** The run a launch started, as a field, when the daemon named it. */
export function episodeFields(result: { readonly episode?: string | undefined }): Field[] {
  if (result.episode === undefined) {
    return [];
  }
  return [textField("episode", result.episode)];
}

/** A seat `spawn` or `respawn` launched, and the pid it runs as. */
export function spawnedBlock(input: {
  readonly verb: "spawned" | "respawned";
  readonly result: SpawnResult;
  readonly look: Look;
}): Block {
  const { verb, result, look } = input;
  return actionBlock({
    look,
    text: [`${verb} `, named(result.seat)],
    fields: [textField("pid", String(result.pid)), ...episodeFields(result)],
  });
}

/** Where the seat's output is logged now, or that it no longer is. */
export function outputLogBlock(result: LogOutputResult, look: Look): Block {
  if (result.outputLog === undefined) {
    return actionBlock({ look, text: ["stopped logging the output of ", named(result.seat)] });
  }
  return actionBlock({
    look,
    text: ["logging the output of ", named(result.seat)],
    fields: [textField("path", result.outputLog)],
  });
}

/** A wait on a channel that ended: signaled, or out of time with no signal. */
export function waitedBlock(result: WaitForResult, look: Look): Block {
  return actionBlock({
    look,
    text: ["waited on ", named(result.channel)],
    fields: [yesNoField("signaled", result.isSignaled)],
  });
}

/** A channel signaled, and how many waits on it the signal woke. */
export function signaledBlock(result: SignalChannelResult, look: Look): Block {
  return actionBlock({
    look,
    text: ["signaled ", named(result.channel)],
    fields: [textField("woken", String(result.woken))],
  });
}
