import { readPipeAction } from "@seatd/protocol/pipe-actions";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { isTranslatorRequirements } from "@seatd/protocol/pipe-translators";
import type {
  TranslatorAction,
  TranslatorOutput,
  TranslatorRequirements,
  TranslatorStreamEvent,
} from "@seatd/protocol/pipe-translators.types";
import { type HelperOptions, HelperProcess } from "../adapters-v2/helper-process.adapter.ts";
import type { PipeTranslator, ReplacementNotice, TranslatorSessionContext } from "./pipe-translator.port.ts";
import { buildTranslatorAction, emptyTranslatorOutput, parseTargetEntity } from "./translator-wire.policy.ts";

function parseExecutableActions(
  rawActions: unknown,
  context: TranslatorSessionContext | undefined,
  generation: number,
): TranslatorAction[] {
  if (!Array.isArray(rawActions)) {
    throw new Error("invalid translator actions array");
  }
  const actions: TranslatorAction[] = [];
  for (const entry of rawActions) {
    if (!(isObject(entry) && isName(entry.id) && isName(entry.name) && isObject(entry.payload))) {
      throw new Error("invalid translator action item");
    }
    if (context === undefined) {
      throw new Error("translator action before open");
    }
    const targetEntity = parseTargetEntity(entry.targetEntity);
    if (entry.targetEntity !== undefined && targetEntity === undefined) {
      throw new Error("invalid translator action targetEntity");
    }
    const { workId } = entry;
    const built = buildTranslatorAction({
      id: entry.id,
      source: context.source,
      actor: context.actor,
      generation,
      name: entry.name,
      payload: entry.payload,
      ...(targetEntity !== undefined && { targetEntity }),
      ...(isName(workId) && { workId }),
    });
    if (!readPipeAction(built.pipeAction).ok) {
      throw new Error("executable translator emitted invalid pipe action");
    }
    actions.push(built);
  }
  return actions;
}

function parseExecutableOutput(
  value: Fields,
  options: { readonly context: TranslatorSessionContext | undefined; readonly generation: number },
): TranslatorOutput {
  if (!(Array.isArray(value.frames) && value.frames.every((frame) => typeof frame === "string"))) {
    throw new Error("invalid executable translator reply");
  }
  const actions = parseExecutableActions(value.actions, options.context, options.generation);
  if (value.rawInput !== undefined) {
    if (!(Array.isArray(value.rawInput) && value.rawInput.every((line) => typeof line === "string"))) {
      throw new Error("invalid executable translator rawInput");
    }
    return { frames: value.frames, actions, rawInput: value.rawInput };
  }
  return { frames: value.frames, actions };
}

class ExecutableTranslator implements PipeTranslator {
  readonly helper: HelperProcess;
  readonly requirements: TranslatorRequirements;
  context: TranslatorSessionContext | undefined;
  generation = 0;

  constructor(helper: HelperProcess, requirements: TranslatorRequirements) {
    this.helper = helper;
    this.requirements = requirements;
  }

  get hasEnded(): boolean {
    return this.helper.isClosed;
  }

  get name(): string {
    return this.requirements.translator;
  }

  exchange(request: Fields): Promise<TranslatorOutput> {
    return this.helper.exchange(request, (value) =>
      parseExecutableOutput(value, { context: this.context, generation: this.generation }),
    );
  }

  async open(context: TranslatorSessionContext): Promise<TranslatorOutput> {
    this.context = context;
    this.generation = context.generation;
    return await this.exchange({
      kind: "open",
      source: context.source,
      sessionId: context.sessionId,
      actor: context.actor,
      generation: context.generation,
      catalog: context.catalog,
    });
  }

  async onStream(event: TranslatorStreamEvent): Promise<TranslatorOutput> {
    return await this.exchange({ kind: "stream", event });
  }

  async onClient(line: string): Promise<TranslatorOutput> {
    return await this.exchange({ kind: "client", line });
  }

  async onReplacement(notice: ReplacementNotice): Promise<TranslatorOutput> {
    this.generation = notice.generation;
    if (this.context !== undefined) {
      this.context = {
        ...this.context,
        generation: notice.generation,
        catalog: notice.catalog,
        negotiation: notice.negotiation,
      };
    }
    return await this.exchange({
      kind: "replace",
      generation: notice.generation,
      catalog: notice.catalog,
    });
  }

  async close(): Promise<TranslatorOutput> {
    if (this.helper.isClosed) {
      return emptyTranslatorOutput();
    }
    try {
      return await this.exchange({ kind: "close" });
    } finally {
      await this.helper.close();
    }
  }
}

async function executableTranslator(options: Omit<HelperOptions, "what">): Promise<PipeTranslator> {
  const helper = new HelperProcess({ ...options, what: "translator" });
  const requirements = await helper.introduction((value) => {
    if (!isTranslatorRequirements(value)) {
      throw new Error("expected translator requirements first");
    }
    return value;
  });
  return new ExecutableTranslator(helper, requirements);
}

export { executableTranslator };
