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
import { Lines } from "../adapters-v2/pipe-lines.policy.ts";
import type { PipeTranslator, ReplacementNotice, TranslatorSessionContext } from "./pipe-translator.port.ts";
import {
  buildTranslatorAction,
  emptyTranslatorOutput,
  framedWire,
  parseTargetEntity,
} from "./translator-wire.policy.ts";

type Child = Bun.Subprocess<"pipe", "pipe", "ignore">;
type Replies = AsyncGenerator<unknown, void>;

async function* readReplies(child: Child): Replies {
  const lines = new Lines();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of child.stdout) {
    for (const line of lines.push(decoder.decode(chunk, { stream: true }))) {
      yield JSON.parse(line);
    }
  }
  throw new Error("executable translator closed its output");
}

async function terminateChild(child: Child): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
  }
  await child.exited;
}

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
  value: unknown,
  expectedSequence: number,
  options: { readonly context: TranslatorSessionContext | undefined; readonly generation: number },
): TranslatorOutput {
  if (
    !isObject(value) ||
    value.sequence !== expectedSequence ||
    !Array.isArray(value.frames) ||
    !value.frames.every((frame) => typeof frame === "string")
  ) {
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
  readonly child: Child;
  readonly replies: Replies;
  readonly requirements: TranslatorRequirements;
  readonly lifetime = new AbortController();
  context: TranslatorSessionContext | undefined;
  generation = 0;
  sequence = 0;
  pending: number | undefined;

  constructor(child: Child, replies: Replies, requirements: TranslatorRequirements) {
    this.child = child;
    this.replies = replies;
    this.requirements = requirements;
  }

  get name(): string {
    return this.requirements.translator;
  }

  async exchange(request: Fields): Promise<TranslatorOutput> {
    if (this.pending !== undefined || this.lifetime.signal.aborted) {
      throw new Error("executable translator unavailable");
    }
    this.pending = this.sequence + 1;
    try {
      this.sequence += 1;
      const expected = this.sequence;
      this.child.stdin.write(framedWire({ ...request, sequence: expected }));
      await this.child.stdin.flush();
      const { value } = await this.replies.next();
      return parseExecutableOutput(value, expected, {
        context: this.context,
        generation: this.generation,
      });
    } catch (error: unknown) {
      await this.terminate();
      throw error;
    } finally {
      this.pending = undefined;
    }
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

  async terminate(): Promise<void> {
    this.lifetime.abort();
    await terminateChild(this.child);
  }

  async close(): Promise<TranslatorOutput> {
    if (this.lifetime.signal.aborted) {
      return emptyTranslatorOutput();
    }
    let output = emptyTranslatorOutput();
    try {
      output = await this.exchange({ kind: "close" });
    } catch (error: unknown) {
      if (!(error instanceof Error)) {
        throw error;
      }
    } finally {
      await this.terminate();
    }
    return output;
  }
}

function signalOptions(signal: AbortSignal | undefined): { readonly signal?: AbortSignal } {
  if (signal === undefined) {
    return {};
  }
  return { signal };
}

async function executableTranslator(argv: readonly string[], signal?: AbortSignal): Promise<PipeTranslator> {
  signal?.throwIfAborted();
  const child = Bun.spawn([...argv], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    env: Object.fromEntries([["PATH", process.env.PATH ?? ""]]),
    ...signalOptions(signal),
  });
  const replies = readReplies(child);
  try {
    const { value } = await replies.next();
    if (!isTranslatorRequirements(value)) {
      throw new Error("expected translator requirements first");
    }
    return new ExecutableTranslator(child, replies, value);
  } catch (error: unknown) {
    await terminateChild(child);
    throw error;
  }
}

export { executableTranslator };
