import type { TargetEntity } from "@seatd/protocol/pipe-actions.types";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import type { TranslatorAction } from "@seatd/protocol/pipe-translators.types";
import type { TranslatorSessionContext } from "./pipe-translator.port.ts";
import { buildTranslatorAction } from "./translator-wire.policy.ts";

/** The session a translator speaks for, and the actions it asks of that session's program. */
class TranslatorState {
  context: TranslatorSessionContext | undefined;
  generation = 0;
  actionSequence = 0;

  hasAction(actionName: string): boolean {
    return this.context?.negotiation.available.actions.includes(actionName) ?? false;
  }

  nextActionId(prefix: string): string {
    this.actionSequence += 1;
    return `${prefix}:${this.generation}:${this.actionSequence}`;
  }

  makeAction(
    id: string,
    name: string,
    options: { readonly payload: Fields; readonly target?: TargetEntity },
  ): TranslatorAction {
    if (this.context === undefined) {
      throw new Error("translator not opened");
    }
    return buildTranslatorAction({
      id,
      source: this.context.source,
      actor: this.context.actor,
      generation: this.generation,
      name,
      payload: options.payload,
      targetEntity: options.target,
    });
  }
}

export { TranslatorState };
