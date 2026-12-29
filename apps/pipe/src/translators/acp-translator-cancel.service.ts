import type { TargetEntity } from "@seatd/protocol/pipe-actions.types";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import type { TranslatorAction, TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import type { OpenTurn, PendingPrompt } from "./acp-translator-answers.service.ts";
import { emptyTranslatorOutput } from "./translator-wire.policy.ts";

/* An ACP client's cancel: it stops the turn that is open, and each prompt no turn has yet once one gets it. */

interface CancelHost {
  readonly activeTurn: OpenTurn | undefined;
  readonly pendingPrompts: ReadonlyMap<string, PendingPrompt>;
  hasAction(actionName: string): boolean;
  nextActionId(prefix: string): string;
  makeAction(
    id: string,
    name: string,
    options: { readonly payload: Fields; readonly target?: TargetEntity },
  ): TranslatorAction;
}

function interruptOf(host: CancelHost, open: OpenTurn): TranslatorAction {
  open.isInterrupted = true;
  return host.makeAction(host.nextActionId("acp-cancel"), "interrupt", {
    payload: { turn: open.turn },
    target: { kind: "turn", id: open.turn },
  });
}

/** Stops the open turn, and marks each prompt not answered yet, for the turn that may still get it. */
function handleCancel(host: CancelHost): TranslatorOutput {
  if (!host.hasAction("interrupt")) {
    return emptyTranslatorOutput();
  }
  for (const prompt of host.pendingPrompts.values()) {
    prompt.isCancelled = true;
  }
  if (host.activeTurn === undefined) {
    return emptyTranslatorOutput();
  }
  return { frames: [], actions: [interruptOf(host, host.activeTurn)] };
}

/** The interrupt still owed once the open turn has `input`, if the client cancelled it before. */
function heldInterruptOf(host: CancelHost, input: string | null): TranslatorAction[] {
  const { activeTurn } = host;
  if (
    activeTurn === undefined ||
    activeTurn.isInterrupted ||
    host.pendingPrompts.get(input ?? "")?.isCancelled !== true
  ) {
    return [];
  }
  return [interruptOf(host, activeTurn)];
}

export { handleCancel, heldInterruptOf };
