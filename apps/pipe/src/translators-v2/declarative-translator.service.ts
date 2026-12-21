import type {
  TranslatorAction,
  TranslatorOutput,
  TranslatorRequirements,
  TranslatorStreamEvent,
} from "@seatd/protocol/pipe-translators.types";
import {
  type CompiledTranslatorSpec,
  compileTranslatorSpec,
  parseClientForDeclarative,
} from "./declarative-translator.policy.ts";
import type { PipeTranslator, ReplacementNotice, TranslatorSessionContext } from "./pipe-translator.port.ts";
import { buildTranslatorAction, emptyTranslatorOutput, framedWire } from "./translator-wire.policy.ts";

class DeclarativeTranslatorState implements PipeTranslator {
  readonly compiled: CompiledTranslatorSpec;
  context: TranslatorSessionContext | undefined;
  sessionId = "";
  generation = 0;
  sequence = 0;

  constructor(compiled: CompiledTranslatorSpec) {
    this.compiled = compiled;
  }

  get name(): string {
    return this.compiled.requirements.translator;
  }

  get requirements(): TranslatorRequirements {
    return this.compiled.requirements;
  }

  open(context: TranslatorSessionContext): TranslatorOutput {
    this.context = context;
    this.sessionId = context.sessionId;
    this.generation = context.generation;
    return emptyTranslatorOutput();
  }

  onStream(event: TranslatorStreamEvent): TranslatorOutput {
    if (event.kind !== "fact") {
      return emptyTranslatorOutput();
    }
    const frames: string[] = [];
    for (const rule of this.compiled.factRules) {
      if (rule.fact === event.fact.name) {
        const rendered = rule.render(event.fact, this.sessionId);
        if (rendered !== undefined) {
          frames.push(framedWire(rendered));
        }
      }
    }
    return { frames, actions: [] };
  }

  onClient(line: string): TranslatorOutput {
    if (this.context === undefined) {
      return emptyTranslatorOutput();
    }
    const record = parseClientForDeclarative(line);
    if (record === undefined) {
      return emptyTranslatorOutput();
    }
    const actions: TranslatorAction[] = [];
    for (const rule of this.compiled.clientRules) {
      const matched = rule.match(record);
      if (matched !== undefined) {
        this.sequence += 1;
        actions.push(
          buildTranslatorAction({
            id: `${this.name}:${this.generation}:${this.sequence}`,
            source: this.context.source,
            actor: this.context.actor,
            generation: this.generation,
            name: matched.action,
            payload: matched.payload,
          }),
        );
      }
    }
    return { frames: [], actions };
  }

  onReplacement(notice: ReplacementNotice): TranslatorOutput {
    this.generation = notice.generation;
    if (this.context !== undefined) {
      this.context = {
        ...this.context,
        generation: notice.generation,
        catalog: notice.catalog,
        negotiation: notice.negotiation,
      };
    }
    return emptyTranslatorOutput();
  }

  close(): TranslatorOutput {
    this.context = undefined;
    return emptyTranslatorOutput();
  }
}

function declarativeTranslator(spec: unknown): PipeTranslator {
  return new DeclarativeTranslatorState(compileTranslatorSpec(spec));
}

export { declarativeTranslator };
