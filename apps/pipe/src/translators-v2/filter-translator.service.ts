import type { Fields, InterfaceName } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { CORE, isCoreName, isName } from "@seatd/protocol/pipe-interfaces-core";
import type {
  TranslatorOutput,
  TranslatorRequirements,
  TranslatorStreamEvent,
} from "@seatd/protocol/pipe-translators.types";
import type {
  ClientRefusal,
  PipeTranslator,
  ReplacementNotice,
  TranslatorSessionContext,
} from "./pipe-translator.port.ts";
import {
  buildTranslatorAction,
  emptyTranslatorOutput,
  framedWire,
  parseTargetEntity,
  parseWireLine,
} from "./translator-wire.policy.ts";

interface FilterTranslatorOptions {
  readonly name?: string;
  readonly interfaces?: readonly InterfaceName[];
  readonly facts?: readonly string[];
  readonly actions?: readonly string[];
  readonly requiredInterfaces?: readonly InterfaceName[];
  readonly requiredActions?: readonly string[];
  readonly shouldForwardOutput?: boolean;
  readonly shouldForwardOutcomes?: boolean;
}

function buildFilterRequirements(options: FilterTranslatorOptions): TranslatorRequirements {
  const requiredInterfaces = options.requiredInterfaces ?? [];
  const requiredSet = new Set<InterfaceName>(requiredInterfaces);
  const optionalInterfaces = (options.interfaces ?? []).filter((entry) => !requiredSet.has(entry));
  const requiredActions = options.requiredActions ?? [];
  const requiredActionSet = new Set<string>(requiredActions);
  const optionalActions = (options.actions ?? []).filter((entry) => !requiredActionSet.has(entry));
  return {
    translator: options.name ?? "filter",
    requiredInterfaces,
    optionalInterfaces,
    requiredActions,
    optionalActions,
  };
}

function refusedOutput(refusal: ClientRefusal): TranslatorOutput {
  return { frames: [framedWire({ kind: "refused", ...refusal })], actions: [] };
}

class FilterTranslatorState implements PipeTranslator {
  readonly name: string;
  readonly requirements: TranslatorRequirements;
  readonly allowedInterfaces: ReadonlySet<InterfaceName> | undefined;
  readonly allowedFacts: ReadonlySet<string> | undefined;
  readonly allowedActions: ReadonlySet<string> | undefined;
  readonly shouldForwardOutput: boolean;
  readonly shouldForwardOutcomes: boolean;
  context: TranslatorSessionContext | undefined;
  generation = 0;
  sequence = 0;

  constructor(options: FilterTranslatorOptions) {
    this.name = options.name ?? "filter";
    this.requirements = buildFilterRequirements(options);
    if (options.interfaces !== undefined) {
      this.allowedInterfaces = new Set(options.interfaces);
    }
    if (options.facts !== undefined) {
      this.allowedFacts = new Set(options.facts);
    }
    if (options.actions !== undefined) {
      this.allowedActions = new Set(options.actions);
    }
    this.shouldForwardOutput = options.shouldForwardOutput === true;
    this.shouldForwardOutcomes = options.shouldForwardOutcomes === true;
  }

  open(context: TranslatorSessionContext): TranslatorOutput {
    this.context = context;
    this.generation = context.generation;
    return emptyTranslatorOutput();
  }

  allowsFact(factName: string): boolean {
    if (this.allowedFacts !== undefined && !this.allowedFacts.has(factName)) {
      return false;
    }
    if (this.allowedInterfaces === undefined) {
      return true;
    }
    if (isCoreName(factName)) {
      return this.allowedInterfaces.has(CORE[factName]);
    }
    return this.allowedFacts?.has(factName) === true;
  }

  /** Whether the client asked for this kind of event, or gets it without asking. */
  forwards(event: TranslatorStreamEvent): boolean {
    switch (event.kind) {
      case "fact":
        return this.allowsFact(event.fact.name);
      case "output":
        return this.shouldForwardOutput;
      case "process":
        return this.allowedInterfaces === undefined || this.allowedInterfaces.has("process@1");
      case "outcome":
      case "action":
        return this.shouldForwardOutcomes;
      default:
        return event.kind === "gap" || event.kind === "closed" || event.kind === "catalog";
    }
  }

  onStream(event: TranslatorStreamEvent): TranslatorOutput {
    if (this.forwards(event)) {
      return { frames: [framedWire(event)], actions: [] };
    }
    if (event.kind === "outcome" && event.receipt.outcome === "refused") {
      const { id, detail, reason } = event.receipt;
      return refusedOutput({ id, reason: detail ?? reason ?? "refused" });
    }
    return emptyTranslatorOutput();
  }

  readonly onRefused = refusedOutput;

  onClient(line: string): TranslatorOutput {
    const { context } = this;
    if (line.trim().length === 0 || context === undefined) {
      return emptyTranslatorOutput();
    }
    const record = parseWireLine(line);
    if (record === undefined || !isName(record.name)) {
      return refusedOutput({ reason: "expected one JSON object with the name of an action" });
    }
    const { name } = record;
    let given: string | undefined;
    if (isName(record.id)) {
      given = record.id;
    }
    const isAllowed = this.allowedActions === undefined || this.allowedActions.has(name);
    if (!(isAllowed && Object.hasOwn(context.catalog.actions, name))) {
      return refusedOutput({ id: given, name, reason: "this program takes no such action here" });
    }
    this.sequence += 1;
    const id = given ?? `filter:${this.generation}:${this.sequence}`;
    let payload: Fields = {};
    if (isObject(record.payload)) {
      ({ payload } = record);
    }
    const targetEntity = parseTargetEntity(record.targetEntity);
    if (record.targetEntity !== undefined && targetEntity === undefined) {
      return refusedOutput({ id, name, reason: "targetEntity needs a kind and an id" });
    }
    let workId: string | undefined;
    if (isName(record.workId)) {
      ({ workId } = record);
    }
    const action = buildTranslatorAction({
      id,
      source: context.source,
      actor: context.actor,
      generation: this.generation,
      name,
      payload,
      ...(targetEntity !== undefined && { targetEntity }),
      ...(workId !== undefined && { workId }),
    });
    return { frames: [], actions: [action] };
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

function filterTranslator(options: FilterTranslatorOptions = {}): PipeTranslator {
  return new FilterTranslatorState(options);
}

export type { FilterTranslatorOptions };
export { filterTranslator };
