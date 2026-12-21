import type { Fields, InterfaceName } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { CORE, isCoreName, isName } from "@seatd/protocol/pipe-interfaces-core";
import type {
  TranslatorOutput,
  TranslatorRequirements,
  TranslatorStreamEvent,
} from "@seatd/protocol/pipe-translators.types";
import type { PipeTranslator, ReplacementNotice, TranslatorSessionContext } from "./pipe-translator.port.ts";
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

  onStream(event: TranslatorStreamEvent): TranslatorOutput {
    if (event.kind === "fact") {
      if (!this.allowsFact(event.fact.name)) {
        return emptyTranslatorOutput();
      }
      return { frames: [framedWire(event)], actions: [] };
    }
    if (event.kind === "output") {
      if (!this.shouldForwardOutput) {
        return emptyTranslatorOutput();
      }
      return { frames: [framedWire(event)], actions: [] };
    }
    if (event.kind === "outcome") {
      if (!this.shouldForwardOutcomes) {
        return emptyTranslatorOutput();
      }
      return { frames: [framedWire(event)], actions: [] };
    }
    if (event.kind === "gap" || event.kind === "closed" || event.kind === "catalog") {
      return { frames: [framedWire(event)], actions: [] };
    }
    return emptyTranslatorOutput();
  }

  onClient(line: string): TranslatorOutput {
    const record = parseWireLine(line);
    if (record === undefined || !isName(record.name) || this.context === undefined) {
      return emptyTranslatorOutput();
    }
    if (this.allowedActions !== undefined && !this.allowedActions.has(record.name)) {
      return emptyTranslatorOutput();
    }
    if (!Object.hasOwn(this.context.catalog.actions, record.name)) {
      return emptyTranslatorOutput();
    }
    this.sequence += 1;
    let id = `filter:${this.generation}:${this.sequence}`;
    if (isName(record.id)) {
      ({ id } = record);
    }
    let payload: Fields = {};
    if (isObject(record.payload)) {
      ({ payload } = record);
    }
    const targetEntity = parseTargetEntity(record.targetEntity);
    if (record.targetEntity !== undefined && targetEntity === undefined) {
      throw new Error("invalid filter action targetEntity");
    }
    let workId: string | undefined;
    if (isName(record.workId)) {
      ({ workId } = record);
    }
    const action = buildTranslatorAction({
      id,
      source: this.context.source,
      actor: this.context.actor,
      generation: this.generation,
      name: record.name,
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
